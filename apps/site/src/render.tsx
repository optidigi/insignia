import { renderToString } from 'preact-render-to-string';
import { Home } from './home';
import { Footer, Header, type Page, pathsFor } from './layout';
import { Support } from './support';

export function pageHtml(page: Page, lang: string, article: string | null) {
  const paths = pathsFor(lang);
  const t = (en: string, nl: string) => (lang === 'en' ? en : nl);
  const [title, description] = {
    home: [paths.title, paths.description],
    support: [
      t('Support centre', 'Hulp en contact') + ' · Insignia',
      t(
        'Get help setting up Insignia for Shopify, preparing artwork and handling orders.',
        'Hulp bij het instellen van Insignia voor Shopify, ontwerpen en bestellingen.',
      ),
    ],
    privacy: [
      t('Privacy policy', 'Privacybeleid') + ' · Insignia',
      t(
        'How Insignia, the Shopify app by Optidigi V.O.F., processes personal data.',
        'Hoe Insignia, de Shopify-app van Optidigi V.O.F., persoonsgegevens verwerkt.',
      ),
    ],
    terms: [
      t('Terms of service', 'Voorwaarden') + ' · Insignia',
      t(
        'Terms of service and data processing agreement for the Insignia Shopify app.',
        'Gebruiksvoorwaarden en verwerkersovereenkomst voor de Insignia Shopify-app.',
      ),
    ],
  }[page];
  const home = page === 'home';
  const content = home
    ? renderToString(<Home language={lang} />)
    : [
        '<div id="top">' + renderToString(<Header lang={lang} page={page} />) + '</div>',
        page === 'support' ? renderToString(<Support lang={lang} />) : article,
        renderToString(<Footer lang={lang} page={page} />),
      ].join('\n');
  return `<!doctype html>
<html lang="${lang}" data-page="${page}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<meta name="description" content="${description}">
<link rel="canonical" href="https://insigniacustomizer.com${paths[page]}">
<link rel="alternate" hreflang="en" href="https://insigniacustomizer.com${pathsFor('en')[page]}">
<link rel="alternate" hreflang="nl" href="https://insigniacustomizer.com${pathsFor('nl')[page]}">
<link rel="icon" href="/logo.png">
<link rel="preload" href="/assets/dm.woff2" as="font" type="font/woff2" crossorigin>
<script>
let preference;
try {preference=localStorage.getItem('site-theme')} catch {}
document.documentElement.dataset.theme=preference || (matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light')
</script>
<link rel="stylesheet" href="/site.css?v=__BUILD__">
<noscript><style>#site :is(.theme,#menu,.choose,.tools,.launch,#sheet,.cursor,.textAction,.scene1 .access){display:none}#site .model .print{outline:none;cursor:default}#site .model .print:before{display:none}.chooser [hidden]{display:block}.studio{display:flex;justify-content:center;flex-wrap:wrap;gap:32px}.model{width:min(450px,90%)}.receipt{margin:0}header nav:not(.open){display:flex;position:static} @media(max-width:860px){header nav:not(.open){display:none}}</style></noscript>
<script defer src="/${home ? 'landing' : 'navigation'}.js?v=__BUILD__"></script>
</head>
<body><!--email_off--><div id="site">${content}</div><!--/email_off--></body>
</html>`;
}
export { pathsFor };
