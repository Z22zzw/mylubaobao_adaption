import { formatCaptionTime } from '../../contracts/captions.ts';
import type { MeetingMinutesVersion } from '../../contracts/meeting-minutes.ts';
import './minutes-evidence.css';

export function MinutesEvidence({ evidence }: Pick<MeetingMinutesVersion, 'evidence'>) {
  if (!evidence?.length) return null;

  return (
    <details className="minutes-evidence">
      <summary>原文依据</summary>
      <ul>
        {evidence.map(({ text, quote, startMs, endMs }, index) => (
          <li key={index}>
            <p>{text}</p>
            <blockquote>
              <div className="small muted">
                <time dateTime={`PT${startMs / 1_000}S`}>{formatCaptionTime(startMs)}</time>
                {' 至 '}
                <time dateTime={`PT${endMs / 1_000}S`}>{formatCaptionTime(endMs)}</time>
              </div>
              <p>{quote}</p>
            </blockquote>
          </li>
        ))}
      </ul>
    </details>
  );
}
