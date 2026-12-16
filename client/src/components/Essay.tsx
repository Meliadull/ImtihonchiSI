import { useI18n } from '../i18n';

/** Words are counted the same way everywhere: runs of letters or digits (apostrophes and hyphens stay inside a word). */
export function wordCount(text: string | null | undefined) {
  if (!text) return 0;
  return text.match(/[\p{L}\p{N}]+(?:['’ʼ‘`-][\p{L}\p{N}]+)*/gu)?.length ?? 0;
}

export type Rubric = { name: string; max: number }[] | null | undefined;

/** The criteria the essay will be graded by, as the student and the teacher see them. */
export function RubricList({ rubric, scores }: { rubric: Rubric; scores?: ({ score: number; comment?: string | null } | null)[] | null }) {
  const { t } = useI18n();
  if (!rubric?.length) return null;
  return (
    <div className="essay-rubric">
      <div className="tiny muted bold">{t('essay.rubric')}</div>
      <ul>
        {rubric.map((c, i) => (
          <li key={i}>
            <span className="grow">{c.name}</span>
            <span className="nowrap bold">{scores?.[i] ? `${scores[i]!.score} / ${c.max}` : t('essay.upTo', { n: c.max })}</span>
            {scores?.[i]?.comment ? <div className="essay-crit-comment">{scores[i]!.comment}</div> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Word counter with the limits: red outside them. */
export function WordCounter({ text, min, max }: { text: string; min?: number | null; max?: number | null }) {
  const { t } = useI18n();
  const n = wordCount(text);
  const bad = (min && n < min) || (max && n > max);
  return (
    <span className={`essay-count ${bad ? 'bad' : n ? 'ok' : ''}`}>
      {t('essay.words', { n })}
      {min && max ? ` · ${t('essay.range', { min, max })}` : min ? ` · ${t('essay.atLeast', { n: min })}` : max ? ` · ${t('essay.atMost', { n: max })}` : ''}
    </span>
  );
}

export function EssayInput({ value, onChange, onBlur, min, max, rubric }: { value: string; onChange: (v: string) => void; onBlur?: () => void; min?: number | null; max?: number | null; rubric: Rubric }) {
  const { t } = useI18n();
  return (
    <div className="essay-box">
      <RubricList rubric={rubric} />
      <textarea
        className="input essay-area"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onBlur}
        placeholder={t('essay.placeholder')}
        maxLength={20000}
        spellCheck={false}
        autoFocus
      />
      <div className="row between small">
        <WordCounter text={value} min={min} max={max} />
        <span className="muted tiny">{t('essay.autosave')}</span>
      </div>
    </div>
  );
}
