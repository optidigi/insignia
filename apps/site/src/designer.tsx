import { type Artwork, configSchema, Designer, type DesignerPorts, type Print } from '@insignia/designer';
import { render } from 'preact';

declare global {
  interface Window {
    startPreview: (args: {
      lang: string;
      theme: string;
      config: unknown;
      artwork: Artwork;
      print: Print;
      close: () => void;
      keyboard: boolean;
    }) => void;
  }
}
window.startPreview = ({ lang, theme, config, artwork, print, close, keyboard }) => {
  document.documentElement.lang = lang;
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
  // This artwork-only preview has no store, storage service or cart.
  const urls: string[] = [];
  const ports: DesignerPorts = {
    artwork: {
      async upload(file, { signal }) {
        const image = new Image();
        const url = URL.createObjectURL(file);
        urls.push(url);
        image.src = url;
        await image.decode();
        signal.throwIfAborted();
        const width = image.naturalWidth,
          height = image.naturalHeight;
        return {
          id: crypto.randomUUID(),
          name: file.name,
          url,
          width,
          height,
          ...(file.type === 'image/svg+xml' ? {} : { pixels: { width, height } }),
        };
      },
    },
    cart: {
      async commit() {
        throw new Error('Preview only');
      },
    },
  };
  window.addEventListener(
    'pagehide',
    () => {
      for (const url of urls) URL.revokeObjectURL(url);
    },
    { once: true },
  );
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !event.defaultPrevented) {
      event.preventDefault();
      close();
    }
  });
  render(
    <Designer
      config={configSchema.parse(config)}
      isOpen
      previewOnly
      ports={ports}
      initialArtworks={[artwork]}
      initialPrints={[print]}
      previewNotice={
        lang === 'nl' ? 'Voorbeeld · Je wijzigingen blijven in dit venster.' : 'Preview · Changes stay in this window.'
      }
      locale={lang}
      entryFocusSignal={{ keyboard }}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    />,
    document.getElementById('root')!,
  );
};
