import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import { useState } from 'react';
import {
  TeamFilterSelect,
  type TeamFilterValue,
  withTeamFilter,
} from '../components/TeamFilterSelect';

interface UserCategoryStat {
  userId: number;
  username: string;
  category: string;
  correct: number;
  incorrect: number;
}

export function InsightDetailsPage() {
  const [teamFilter, setTeamFilter] = useState<TeamFilterValue>('all');

  const { data: stats = [], isLoading } = useQuery<UserCategoryStat[]>({
    queryKey: ['insights-details', teamFilter],
    queryFn: () => api.get<UserCategoryStat[]>(withTeamFilter('/quiz/insights-details', teamFilter)),
    staleTime: 1000 * 60 * 10,
  });

  if (isLoading) return <div className="loading">Loading…</div>;

  if (stats.length === 0) {
    return (
      <div className="page">
        <div className="card">
          <h2>User Stats by Category</h2>
          <p>No data available yet. Play some rounds to see statistics!</p>
        </div>
      </div>
    );
  }

  // Group stats by category
  const statsByCategory = stats.reduce(
    (acc, stat) => {
      if (!acc[stat.category]) {
        acc[stat.category] = [];
      }
      acc[stat.category].push(stat);
      return acc;
    },
    {} as Record<string, UserCategoryStat[]>,
  );

  // Get sorted category names
  const categories = Object.keys(statsByCategory).sort();

  return (
    <div className="page">
      <div className="card">
        <h2>User Stats by Category</h2>
        <TeamFilterSelect value={teamFilter} onChange={setTeamFilter} />

        {categories.map((category) => (
          <div key={category} style={{ marginBottom: '2rem' }}>
            <h3 style={{ marginTop: '1.5rem' }}>{category}</h3>
            <div style={{ overflowX: 'auto' }}>
              <table className="results-table" style={{ minWidth: '600px' }}>
                <thead>
                  <tr>
                    <th>User</th>
                    <th style={{ textAlign: 'center' }}>Correct</th>
                    <th style={{ textAlign: 'center' }}>Incorrect</th>
                    <th style={{ textAlign: 'center' }}>Total</th>
                    <th style={{ textAlign: 'center' }}>Accuracy</th>
                  </tr>
                </thead>
                <tbody>
                  {statsByCategory[category].map((stat) => {
                    const total = stat.correct + stat.incorrect;
                    const accuracy = total > 0 ? Math.round((stat.correct / total) * 100) : 0;
                    return (
                      <tr key={`${stat.userId}-${stat.category}`}>
                        <td>{stat.username}</td>
                        <td style={{ textAlign: 'center', color: '#00ff41' }}>{stat.correct}</td>
                        <td style={{ textAlign: 'center', color: '#ff4141' }}>{stat.incorrect}</td>
                        <td style={{ textAlign: 'center' }}>{total}</td>
                        <td style={{ textAlign: 'center' }}>{accuracy}%</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
