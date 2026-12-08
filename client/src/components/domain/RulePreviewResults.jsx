import { formatDateLong } from '../../utils/formatters';
import styles from './RulePreviewResults.module.css';

export function RulePreviewResults({ result, error, loading }) {
  if (loading) {
    return <div className={styles.status}>Running preview…</div>;
  }

  if (error) {
    // 400: the query itself was rejected (fix the SQL). 429: too many
    // previews (wait). 5xx: the preview sandbox couldn't run it right now.
    let heading = 'Preview rejected';
    if (error.status === 429) heading = 'Slow down';
    else if (error.status >= 500) heading = 'Preview unavailable';
    return (
      <div className={styles.error}>
        <div className="mono-label">{heading}</div>
        <p>{error.message}</p>
      </div>
    );
  }

  if (!result) return null;

  const columns = result.sampleRows.length ? Object.keys(result.sampleRows[0]) : [];

  return (
    <div className={styles.wrapper}>
      <div className={styles.header}>
        <span className="mono-label">{result.rowCount} row{result.rowCount === 1 ? '' : 's'} (capped at 50)</span>
        <span className="mono-label">Run at {formatDateLong(result.executedAt)}</span>
      </div>

      {columns.length === 0 ? (
        <p className={styles.empty}>Query ran successfully but returned no rows.</p>
      ) : (
        <div className={styles.tableScroll}>
          <table className={styles.table}>
            <thead>
              <tr>
                {columns.map((col) => <th key={col} className="mono-label">{col}</th>)}
              </tr>
            </thead>
            <tbody>
              {result.sampleRows.map((row, i) => (
                <tr key={i}>
                  {columns.map((col) => <td key={col}>{String(row[col] ?? '—')}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
