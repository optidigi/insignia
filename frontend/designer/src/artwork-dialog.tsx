import { ARTWORK_MAX_MIB, ARTWORK_UPLOAD_ACCEPT } from '@insignia/contracts';
import type { TargetedEvent } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { useLocale } from './customer-locale';
import type { DesignerState } from './designer-state';
import { ArtworkFile, FileName } from './file-name';
import { IconAlertTriangle, IconArrowRight, IconCloudUpload } from './legacy-icons';
import type { Artwork } from './model';

/** The body of the artwork dialog: upload a file, reuse one of this design's files, or leave the artwork for later. */
export function ArtworkDialogBody({
  upload,
  error,
  retryFile,
  artworks,
  canDefer,
  onFile,
  onCancelUpload,
  onChoose,
  onClose,
}: {
  upload: DesignerState['upload'];
  /** What went wrong with the last upload, in the buyer's words; empty when nothing did. */
  error: string;
  /** The file last sent, offered again after a failure that another try can solve. */
  retryFile: File | null;
  artworks: readonly Artwork[];
  canDefer: boolean;
  onFile: (file: File) => void;
  onCancelUpload: () => void;
  /** An artwork ID, or `later`. */
  onChoose: (id: string) => void;
  onClose: () => void;
}) {
  const { t } = useLocale();
  const [dragging, setDragging] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const zoneRef = useRef<HTMLElement>(null);
  const uploading = upload.kind === 'reading';
  const fileName = upload.kind === 'idle' ? undefined : upload.fileName;
  // Starting or cancelling an upload removes the button that was pressed. While uploading, the focus goes to the zone
  // around Cancel upload and not to that button: a second press of Enter would cancel the upload.
  // Moving the focus can cut the alert short, so the buttons after a failure also say the cause.
  useEffect(() => {
    if (document.activeElement !== document.body) return;
    (upload.kind === 'reading' ? zoneRef.current : zoneRef.current?.querySelector('button'))?.focus();
  }, [upload.kind]);
  function choose(file: File | undefined) {
    if (!file) return;
    if (fileRef.current) fileRef.current.value = '';
    onFile(file);
  }
  return (
    <div className="artwork-dialog-body">
      {/* biome-ignore lint/a11y/noStaticElementInteractions: Keyboard users can open the file chooser with Browse files. */}
      <section
        ref={zoneRef}
        aria-label={fileName}
        tabIndex={-1}
        className={`upload-zone ${uploading ? 'is-uploading' : ''} ${error ? 'has-error' : ''} ${dragging ? 'dragging' : ''}`}
        onDragOver={(e) => {
          e.preventDefault();
          if (!uploading) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          if (!uploading) choose(event.dataTransfer?.files[0]);
        }}
      >
        {uploading ? (
          <span className="upload-spinner" aria-hidden="true" />
        ) : error ? (
          <IconAlertTriangle size={28} />
        ) : (
          <IconCloudUpload size={32} />
        )}
        <strong aria-live="polite" aria-atomic="true">
          {error
            ? t('customer:artwork.uploadErrorTitle')
            : uploading
              ? upload.kind === 'reading' && upload.phase === 'processing'
                ? t('customer:artwork.processingFile')
                : upload.kind === 'reading' && upload.phase === 'uploading'
                  ? t('customer:artwork.uploadingFile')
                  : t('customer:artwork.openingFile')
              : t('customer:artwork.dropFile')}
        </strong>
        {fileName && (
          <div className="upload-filename">
            <FileName name={fileName} />
          </div>
        )}
        {error ? (
          <>
            <p className="upload-error" id="artwork-upload-error" role="alert">
              {error}
            </p>
            <div className="upload-failure-actions">
              {upload.kind === 'failed' && (upload.reason === 'session-limited' || upload.reason === 'rate-limited') ? (
                <button
                  type="button"
                  className="secondary-button"
                  aria-describedby="artwork-upload-error"
                  onClick={onClose}
                >
                  {t('customer:artwork.closeUploadError')}
                </button>
              ) : (
                <>
                  {upload.kind === 'failed' &&
                    ['upload-failed', 'processing-failed', 'processing-timeout'].includes(upload.reason) &&
                    retryFile?.name === fileName && (
                      <button
                        type="button"
                        className="primary-button"
                        aria-describedby="artwork-upload-error"
                        onClick={() => choose(retryFile ?? undefined)}
                      >
                        {t('customer:artwork.retryUpload')}
                      </button>
                    )}
                  <button
                    type="button"
                    className="secondary-button"
                    aria-describedby="artwork-upload-error"
                    onClick={() => fileRef.current?.click()}
                  >
                    {t('customer:artwork.chooseAnotherFile')}
                  </button>
                </>
              )}
            </div>
          </>
        ) : uploading ? (
          <button type="button" className="upload-cancel" onClick={onCancelUpload}>
            {t('customer:artwork.cancelUpload')}
          </button>
        ) : (
          <span>
            {t('customer:artwork.or')}{' '}
            <button
              type="button"
              aria-description={t('customer:artwork.uploadArtworkFile')}
              onClick={() => fileRef.current?.click()}
            >
              {t('customer:artwork.browseFiles')}
            </button>
          </span>
        )}
        <small>{t('customer:artwork.fileRequirements', { maxSizeMb: ARTWORK_MAX_MIB })}</small>
        <input
          ref={fileRef}
          type="file"
          accept={ARTWORK_UPLOAD_ACCEPT}
          hidden
          onChange={(e: TargetedEvent<HTMLInputElement>) => choose(e.currentTarget.files?.[0])}
        />
      </section>
      {artworks.length > 0 && (
        <>
          <div className="section-label">
            <h3>
              {artworks.some((artwork) => !artwork.sample)
                ? t('customer:artwork.files')
                : t('customer:artwork.samples')}
            </h3>
          </div>
          <div className="artwork-library">
            {artworks.map((a) => (
              <ArtworkFile key={a.id} artwork={a} onChoose={onChoose} />
            ))}
          </div>
        </>
      )}
      {canDefer && (
        <button type="button" className="later-button" onClick={() => onChoose('later')}>
          <IconCloudUpload size={18} />
          <span>
            <strong>{t('customer:artwork.provideArtworkLater')}</strong>
          </span>
          <IconArrowRight size={17} />
        </button>
      )}
    </div>
  );
}
