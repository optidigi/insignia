/** Storage signs originals as attachments, so navigating avoids CORS and popups. */
export function startOriginalArtworkDownload(url: string): void {
  window.open(url, '_self');
}
