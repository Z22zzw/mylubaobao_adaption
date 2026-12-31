import type { InteractionQuestion } from '../../contracts/interaction.ts';

const questionTime = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

export function InteractionQuestionList({ label, questions, live = false }: {
  label: string;
  questions: InteractionQuestion[];
  live?: boolean;
}) {
  return (
    <ul className="meeting-question-list" aria-label={label} tabIndex={0}
      aria-live={live ? 'polite' : undefined} aria-relevant={live ? 'additions' : undefined}>
      {questions.map(question => (
        <li key={question.id}>
          <time className="small muted" dateTime={new Date(question.createdAt).toISOString()}>{questionTime.format(question.createdAt)}</time>
          {question.authorName?.trim() && <span className="question-author-name">{question.authorName.trim()}</span>}
          <p dir="auto">{question.text}</p>
        </li>
      ))}
    </ul>
  );
}
