import { label, type Photo } from './client';

export function PhotoGrid({
  photos,
  selected,
  enlarge,
  toggle,
}: {
  photos: Photo[];
  selected: number[];
  enlarge: (photo: Photo) => void;
  toggle: (number: number) => void;
}) {
  const picked = new Set(selected);
  return (
    <div className="eg-grid">
      {photos.map((photo) => (
        <article key={photo.number} data-selected={picked.has(photo.number)}>
          <button
            className="eg-image"
            aria-label={`Ampliar foto ${label(photo.number)}`}
            onClick={() => enlarge(photo)}
          >
            <img
              src={photo.url}
              alt={`Foto ${label(photo.number)}`}
              width={photo.width}
              height={photo.height}
              loading="lazy"
              decoding="async"
            />
          </button>
          <button
            className="eg-select"
            aria-pressed={picked.has(photo.number)}
            onClick={() => toggle(photo.number)}
          >
            Foto {label(photo.number)}{' '}
            <span aria-hidden="true">
              {picked.has(photo.number) ? '✓' : '+'}
            </span>
          </button>
        </article>
      ))}
    </div>
  );
}
