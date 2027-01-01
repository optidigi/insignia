import { Button } from './button';
import { type Lang, pathsFor } from './navigation';

export function Missing({ lang }: { lang: Lang }) {
  const t = (en: string, nl: string) => (lang === 'en' ? en : nl);
  return (
    <main class="missing" id="main">
      <div class="page-title">
        <div class="wrap">
          <h1>{t("This page doesn't exist", 'Deze pagina bestaat niet')}</h1>
          <p>{t('The link may be old or mistyped.', 'De link is misschien oud of verkeerd getypt.')}</p>
          <Button white href={pathsFor(lang).home}>
            {t('Go to the homepage', 'Naar de homepage')}
          </Button>
        </div>
      </div>
    </main>
  );
}
