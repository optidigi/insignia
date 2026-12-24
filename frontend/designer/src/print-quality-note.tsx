import { useLocale } from './customer-locale';
import { IconAlertTriangle } from './legacy-icons';

export function PrintQualityNote({ notes }: { notes: readonly string[] }) {
  const { t } = useLocale();
  if (!notes.length) return null;
  return (
    <div className="print-quality-note">
      <IconAlertTriangle size={18} aria-hidden="true" />
      <div>
        <strong>{t('customer:artwork.lowResolution')}</strong>
        {notes.map((note) => (
          <p key={note}>{note}</p>
        ))}
      </div>
    </div>
  );
}
