import {
  Injectable,
  BadRequestException,
  ConflictException,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '@prisma/client';
import { CreateRoundDto } from './dto/create-round.dto';
import { SubmitAnswerDto } from './dto/submit-answer.dto';

type AuthUser = { id: number; role: string };

const roundDetailInclude = {
  questions: {
    include: {
      question: {
        include: { category: true, difficulty: true, creator: true },
      },
    },
    orderBy: { order: 'asc' as const },
  },
  answers: {
    include: { user: { select: { id: true, username: true } } },
  },
  finalizations: {
    include: { user: { select: { id: true, username: true } } },
  },
  createdBy: { select: { id: true, username: true } },
  team: { select: { id: true, name: true } },
};

@Injectable()
export class QuizService {
  constructor(private prisma: PrismaService) {}

  private isAdmin(user: AuthUser): boolean {
    return user.role === 'ADMIN';
  }

  private async getMyTeamIds(userId: number): Promise<string[]> {
    const membership = await this.prisma.userTeam.findMany({
      where: { userId },
      select: { teamId: true },
    });
    return membership.map((m) => m.teamId);
  }

  private async assertTeamMember(userId: number, teamId: string) {
    const membership = await this.prisma.userTeam.findUnique({
      where: { userId_teamId: { userId, teamId } },
    });
    if (!membership) {
      throw new ForbiddenException('You are not a member of this team');
    }
  }

  private async assertCanParticipate(
    round: { teamId: string | null },
    userId: number,
  ) {
    if (round.teamId === null) return;
    await this.assertTeamMember(userId, round.teamId);
  }

  private async assertCanViewRound(
    round: { teamId: string | null },
    user: AuthUser,
  ) {
    if (round.teamId === null) return;
    if (this.isAdmin(user)) return;
    await this.assertTeamMember(user.id, round.teamId);
  }

  private async getActiveForScope(teamId: string | null) {
    return this.prisma.quizRound.findFirst({
      where: { status: 'ACTIVE', teamId },
    });
  }

  async getStatsForUser() {
    const rounds = await this.prisma.quizRound.findMany({
      where: {
        status: 'FINISHED',
      },
      select: {
        questions: { select: { id: true } },
      },
    });
    const totalRounds = rounds.length;
    const totalQuestionsPlayed = rounds.reduce((sum, r) => sum + r.questions.length, 0);
    return { totalRounds, totalQuestionsPlayed };
  }

  async getActiveRoundsForUser(userId: number) {
    const teamIds = await this.getMyTeamIds(userId);
    const rounds = await this.prisma.quizRound.findMany({
      where: {
        status: 'ACTIVE',
        OR: [{ teamId: null }, { teamId: { in: teamIds } }],
      },
      include: roundDetailInclude,
      orderBy: { createdAt: 'desc' },
    });

    // Add team members for team rounds
    return Promise.all(
      rounds.map(async (round) => {
        if (round.teamId) {
          const team = await this.prisma.team.findUnique({
            where: { id: round.teamId },
            include: {
              members: {
                include: { user: { select: { id: true, username: true } } },
              },
            },
          });
          return {
            ...round,
            teamMembers: team?.members?.map((m) => m.user) ?? [],
          };
        }
        return round;
      }),
    );
  }

  async createRound(userId: number, dto: CreateRoundDto) {
    const teamId = dto.teamId ?? null;

    if (teamId) {
      await this.assertTeamMember(userId, teamId);
    }

    const active = await this.getActiveForScope(teamId);
    if (active) {
      const scope = teamId ? 'this team' : 'global';
      throw new ConflictException(`A quiz is already in progress for ${scope}`);
    }

    // Build filter to exclude questions from excluded categories (only for team rounds)
    const excludedCategoryIds = teamId
      ? (
          await this.prisma.teamExcludedCategory.findMany({
            where: { teamId },
            select: { categoryId: true },
          })
        ).map((e) => e.categoryId)
      : [];

    const requestedQuestionCount = dto.questionCount ?? 4;

    // Optimized: Single query to select questions from smallest normalizedPlayCount groups
    // Orders by normalizedPlayCount (smallest first) then randomly within each group
    return this.prisma.$transaction(async (tx) => {
      // Single query: get questions ordered by normalizedPlayCount then randomly
      // This ensures we always pick from smallest normalizedPlayCount groups first
      // SQLite uses RANDOM() for random ordering
      const questions = await tx.$queryRaw<{ id: number }[]>`
        SELECT id
        FROM "Question"
        ${
          excludedCategoryIds.length > 0
            ? Prisma.sql`WHERE "categoryId" NOT IN (${Prisma.join(excludedCategoryIds)})`
            : Prisma.sql`WHERE 1 = 1`
        }
        ORDER BY "normalizedPlayCount" ASC, RANDOM()
        LIMIT ${requestedQuestionCount}
      `;

      if (questions.length === 0) {
        throw new BadRequestException(
          teamId
            ? 'No questions available to start a round (all categories may be excluded)'
            : 'No questions available to start a round',
        );
      }

      const selectedIds = questions.map((q) => q.id);
      let timeoutAt: Date | undefined;
      if (dto.timeoutMinutes) {
        timeoutAt = new Date(Date.now() + dto.timeoutMinutes * 60 * 1000);
      }

      const round = await tx.quizRound.create({
        data: {
          requiredParticipants: dto.requiredParticipants,
          createdById: userId,
          teamId,
          timeoutAt,
          questions: {
            create: selectedIds.map((id, index) => ({
              questionId: id,
              order: index + 1,
            })),
          },
        },
        include: {
          questions: {
            include: {
              question: {
                include: { category: true, difficulty: true },
              },
            },
          },
          team: { select: { id: true, name: true } },
        },
      });

      // Increment both playCount (for statistics) and normalizedPlayCount (for selection)
      await tx.question.updateMany({
        where: { id: { in: selectedIds } },
        data: {
          playCount: { increment: 1 },
          normalizedPlayCount: { increment: 1 },
        },
      });

      return round;
    });
  }

  async submitAnswer(roundId: number, userId: number, dto: SubmitAnswerDto) {
    const round = await this.prisma.quizRound.findUnique({
      where: { id: roundId },
      include: { questions: true },
    });
    if (!round) throw new NotFoundException('Round not found');
    if (round.status !== 'ACTIVE')
      throw new BadRequestException('Round is not active');

    await this.assertCanParticipate(round, userId);

    const rq = round.questions.find((q) => q.questionId === dto.questionId);
    if (!rq) throw new NotFoundException('Question not in this round');

    const finalized = await this.prisma.roundFinalization.findUnique({
      where: { quizRoundId_userId: { quizRoundId: roundId, userId } },
    });
    if (finalized) throw new ConflictException('Already finalized this round');

    if (round.timeoutAt && new Date() > round.timeoutAt) {
      await this.prisma.quizRound.update({
        where: { id: roundId },
        data: { status: 'CANCELLED' },
      });
      throw new BadRequestException('Round has timed out and was cancelled');
    }

    return this.prisma.answer.upsert({
      where: {
        userId_roundQuestionId: { userId, roundQuestionId: rq.id },
      },
      update: { selectedAnswer: dto.selectedAnswer },
      create: {
        quizRoundId: roundId,
        roundQuestionId: rq.id,
        userId,
        selectedAnswer: dto.selectedAnswer,
      },
    });
  }

  async finalizeRound(roundId: number, userId: number) {
    const round = await this.prisma.quizRound.findUnique({
      where: { id: roundId },
      include: { questions: true },
    });
    if (!round) throw new NotFoundException('Round not found');
    if (round.status !== 'ACTIVE')
      throw new BadRequestException('Round is not active');

    await this.assertCanParticipate(round, userId);

    const alreadyFinalized = await this.prisma.roundFinalization.findUnique({
      where: { quizRoundId_userId: { quizRoundId: roundId, userId } },
    });
    if (alreadyFinalized)
      throw new ConflictException('Already finalized this round');

    const answersCount = await this.prisma.answer.count({
      where: { quizRoundId: roundId, userId },
    });

    if (answersCount < round.questions.length) {
      throw new BadRequestException(
        'All questions must be answered before finalization',
      );
    }

    await this.prisma.roundFinalization.create({
      data: { quizRoundId: roundId, userId },
    });

    const finalCount = await this.prisma.roundFinalization.count({
      where: { quizRoundId: roundId },
    });

    if (finalCount >= round.requiredParticipants) {
      await this.prisma.quizRound.update({
        where: { id: roundId },
        data: { status: 'FINISHED', finishedAt: new Date() },
      });
    }
  }

  async cancelRound(roundId: number, user: AuthUser) {
    const round = await this.prisma.quizRound.findUnique({
      where: { id: roundId },
    });
    if (!round) throw new NotFoundException('Round not found');
    if (round.status !== 'ACTIVE')
      throw new BadRequestException('Round is not active');

    if (round.createdById !== user.id && !this.isAdmin(user)) {
      throw new ForbiddenException(
        'Only the round creator or an admin can cancel this round',
      );
    }

    return this.prisma.quizRound.update({
      where: { id: roundId },
      data: { status: 'CANCELLED' },
    });
  }

  async getRound(id: number, user: AuthUser) {
    const round = await this.prisma.quizRound.findUnique({
      where: { id },
      include: roundDetailInclude,
    });
    if (!round) throw new NotFoundException('Round not found');
    await this.assertCanViewRound(round, user);

    // Add team members for team rounds (to show missing participants)
    if (round.teamId) {
      const team = await this.prisma.team.findUnique({
        where: { id: round.teamId },
        include: {
          members: {
            include: { user: { select: { id: true, username: true } } },
          },
        },
      });
      return {
        ...round,
        teamMembers: team?.members?.map((m) => m.user) ?? [],
      };
    }

    return round;
  }

  async getLastFinishedRound(userId: number) {
    const teamIds = await this.getMyTeamIds(userId);
    return this.prisma.quizRound.findFirst({
      where: {
        status: 'FINISHED',
        OR: [{ teamId: null }, { teamId: { in: teamIds } }],
      },
      orderBy: { finishedAt: 'desc' },
      include: {
        questions: {
          include: {
            question: {
              include: { category: true, difficulty: true },
            },
          },
          orderBy: { order: 'asc' },
        },
        answers: {
          include: { user: { select: { id: true, username: true } } },
        },
        team: { select: { id: true, name: true } },
      },
    });
  }

  private async buildRoundFilter(
    user: AuthUser,
    teamFilter?: string,
    categoryFilter?: string,
  ): Promise<Prisma.QuizRoundWhereInput> {
    const base: Prisma.QuizRoundWhereInput = {
      status: { in: ['FINISHED', 'CANCELLED'] },
    };

    // Add category filter
    if (categoryFilter && categoryFilter !== 'all') {
      const categoryId = Number(categoryFilter);
      if (!isNaN(categoryId)) {
        base.questions = {
          some: { question: { categoryId } },
        };
      }
    }

    if (!teamFilter || teamFilter === 'all') {
      if (this.isAdmin(user)) {
        return base;
      }
      const teamIds = await this.getMyTeamIds(user.id);
      return {
        ...base,
        OR: [{ teamId: null }, { teamId: { in: teamIds } }],
      };
    }

    if (teamFilter === 'global') {
      return { ...base, teamId: null };
    }

    if (!this.isAdmin(user)) {
      await this.assertTeamMember(user.id, teamFilter);
    }

    return { ...base, teamId: teamFilter };
  }

  async getHistory(
    user: AuthUser,
    page: number,
    teamFilter?: string,
    categoryFilter?: string,
    pageSize = 25,
  ) {
    const where = await this.buildRoundFilter(user, teamFilter, categoryFilter);
    const skip = (page - 1) * pageSize;
    const [rounds, total] = await Promise.all([
      this.prisma.quizRound.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: pageSize,
        include: {
          questions: {
            include: {
              question: { select: { questionText: true, questionId: true } },
            },
          },
          createdBy: { select: { id: true, username: true } },
          team: { select: { id: true, name: true } },
          _count: { select: { finalizations: true } },
        },
      }),
      this.prisma.quizRound.count({ where }),
    ]);
    return { rounds, total, page, pageSize };
  }

  async getInsights(user: AuthUser, teamFilter?: string) {
    const roundWhere = await this.buildRoundFilter(user, teamFilter);

    const users = await this.prisma.user.findMany({
      where: {
        answers: {
          some: {
            quizRound: roundWhere,
          },
        },
      },
      include: {
        answers: {
          where: {
            quizRound: roundWhere,
          },
          include: {
            roundQuestion: {
              include: { question: true },
            },
          },
        },
      },
    });

    const stats = users.map((u) => {
      const played = u.answers.length;
      const correct = u.answers.filter(
        (a) => a.roundQuestion.question.correctAnswer === a.selectedAnswer,
      ).length;
      return {
        id: u.id,
        username: u.username,
        played,
        correct,
        incorrect: played - correct,
        accuracy: played > 0 ? Math.round((correct / played) * 100) : 0,
      };
    });

    stats.sort((a, b) => b.correct - a.correct);
    return stats;
  }

  async getActivityStats(user: AuthUser, teamFilter?: string) {
    const roundWhere = await this.buildRoundFilter(user, teamFilter);
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    const rounds = await this.prisma.quizRound.findMany({
      where: {
        ...roundWhere,
        status: 'FINISHED',
        finishedAt: { gte: thirtyDaysAgo },
      },
      select: { finishedAt: true },
    });

    const counts: Record<string, number> = {};
    for (let i = 0; i < 30; i++) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      counts[d.toISOString().split('T')[0]] = 0;
    }

    rounds.forEach((r) => {
      if (r.finishedAt) {
        const dateStr = r.finishedAt.toISOString().split('T')[0];
        if (counts[dateStr] !== undefined) {
          counts[dateStr]++;
        }
      }
    });

    return Object.entries(counts)
      .map(([date, count]) => ({ date, count }))
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  async getUserCategoryStats(user: AuthUser, teamFilter?: string) {
    const roundWhere = await this.buildRoundFilter(user, teamFilter);

    // Get all finished rounds with answers, including category info
    const rounds = await this.prisma.quizRound.findMany({
      where: {
        ...roundWhere,
        status: 'FINISHED',
      },
      include: {
        questions: {
          include: {
            question: {
              include: { category: true },
            },
          },
        },
        answers: {
          include: {
            user: { select: { id: true, username: true } },
            roundQuestion: {
              include: { question: { include: { category: true } } },
            },
          },
        },
      },
    });

    // Build a map of userId -> categoryId -> { correct, incorrect }
    const userCategoryMap: Record<
      number,
      Record<string, { username: string; correct: number; incorrect: number }>
    > = {};

    rounds.forEach((round) => {
      round.answers.forEach((answer) => {
        const userId = answer.userId;
        const username = answer.user.username;
        const categoryName = answer.roundQuestion.question.category?.name ?? 'No Category';

        if (!userCategoryMap[userId]) {
          userCategoryMap[userId] = {};
        }
        if (!userCategoryMap[userId][categoryName]) {
          userCategoryMap[userId][categoryName] = { username, correct: 0, incorrect: 0 };
        }

        const isCorrect =
          answer.roundQuestion.question.correctAnswer === answer.selectedAnswer;
        if (isCorrect) {
          userCategoryMap[userId][categoryName].correct += 1;
        } else {
          userCategoryMap[userId][categoryName].incorrect += 1;
        }
      });
    });

    // Convert to flat array for client consumption
    const result: Array<{
      userId: number;
      username: string;
      category: string;
      correct: number;
      incorrect: number;
    }> = [];

    Object.entries(userCategoryMap).forEach(([userId, categories]) => {
      Object.entries(categories).forEach(([category, stats]) => {
        result.push({
          userId: Number(userId),
          username: stats.username,
          category,
          correct: stats.correct,
          incorrect: stats.incorrect,
        });
      });
    });

    // Sort by category, then by username
    result.sort((a, b) => {
      if (a.category !== b.category) return a.category.localeCompare(b.category);
      return a.username.localeCompare(b.username);
    });

    return result;
  }
}
