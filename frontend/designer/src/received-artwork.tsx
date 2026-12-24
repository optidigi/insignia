import { useId } from 'preact/hooks';
import { useLocale } from './customer-locale';
import { IconCheck, IconCloudUpload } from './legacy-icons';
import type { PositionId } from './model';

/** One place of the order that the shopper sends artwork for after ordering. */
export interface SentArtworkPlace {
  key: string;
  name: string;
  /** Its position in the open design; absent for a place of another design in the order. */
  positionId?: PositionId | undefined;
  /** The file the shopper sent. */
  url?: string | undefined;
  /** `taken`: the store has the file, so only the store can change it. */
  state: 'missing' | 'received' | 'taken';
}

/** What the store received. One place alone fills the panel; several get one row each. */
export function ReceivedArtwork({
  places,
  onChange,
}: {
  places: readonly SentArtworkPlace[];
  onChange: (place: SentArtworkPlace) => void;
}) {
  const { t } = useLocale();
  const id = useId();
  const only = places.length === 1 ? places[0] : undefined;
  const message = (place: SentArtworkPlace) =>
    place.state === 'missing'
      ? t('customer:artwork.artworkNeeded')
      : t(place.state === 'taken' ? 'customer:postOrder.taken' : 'customer:postOrder.changeable');
  return (
    <div className={`received-artwork ${only ? 'is-single' : ''}`}>
      {places.every((place) => place.state !== 'missing') && (
        <h2>
          <span className="received-check" aria-hidden="true">
            <IconCheck size={16} />
          </span>
          {t('customer:postOrder.receivedTitle')}
        </h2>
      )}
      {only ? (
        <>
          <p>{message(only)}</p>
          {only.state !== 'taken' && (
            <button type="button" className="secondary-button" onClick={() => onChange(only)}>
              {t('customer:postOrder.change')}
            </button>
          )}
        </>
      ) : (
        <ul>
          {places.map((place, index) => (
            <li key={place.key}>
              <span className="artwork-thumb">
                {place.url ? <img src={place.url} alt="" width={56} height={56} /> : <IconCloudUpload size={24} />}
              </span>
              <span className="received-place">
                <strong id={`${id}-${index}`}>{place.name}</strong>
                <span>{message(place)}</span>
              </span>
              {place.state !== 'taken' && (
                <button
                  type="button"
                  id={`${id}-${index}-change`}
                  className="secondary-button"
                  aria-labelledby={`${id}-${index}-change ${id}-${index}`}
                  onClick={() => onChange(place)}
                >
                  {t(place.state === 'missing' ? 'customer:artwork.choose' : 'customer:artwork.change')}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
