import { I, type Lang, pathsFor } from './navigation';

export function Support({ lang }: { lang: Lang }) {
  const t = (en: string, nl: string) => (lang === 'en' ? en : nl);
  const links = pathsFor(lang);
  const guides = [
    [
      'start',
      'shirt',
      t('Getting started', 'Aan de slag'),
      t(
        'Insignia isn’t listed in the Shopify App Store yet. Email us to ask about access. The Free plan lets you offer one customizable product.',
        'Insignia staat nog niet in de Shopify App Store. Mail ons om toegang aan te vragen. Met Free kun je één product aanbieden dat klanten zelf personaliseren.',
      ),
      t(
        'Once installed, choose a product in Insignia, add photos and set the placements, sizes, methods and prices. Preview the design before publishing. Enable the Insignia app embed in your Shopify theme to show the Customize button.',
        'Kies na de installatie een product in Insignia. Voeg foto’s toe en stel de decoratieplekken, formaten, methoden en prijzen in. Bekijk het voorbeeld voordat je publiceert. Schakel de Insignia-app-embed in je Shopify-thema in om de knop Personaliseren te tonen.',
      ),
      links.home + '#pricing',
      t('Compare plans', 'Vergelijk abonnementen'),
    ],
    [
      'artwork',
      'frame',
      t('Artwork and print quality', 'Ontwerpbestanden en kwaliteit'),
      t(
        'For store orders, use SVG, PNG or JPEG files up to 20 MB. If a PNG or JPEG shows a low resolution warning, try a larger original or choose a smaller print size.',
        'Gebruik voor bestellingen SVG-, PNG- of JPEG-bestanden van maximaal 20 MB. Krijg je bij een PNG of JPEG een waarschuwing over de resolutie? Probeer een groter origineel of kies een kleiner formaat voor je ontwerp.',
      ),
      t(
        'The homepage demo uses PNG and JPEG files under 10 MB. Your demo file stays in your browser. In a store, Insignia checks uploaded artwork and keeps the original for production.',
        'De demo op de homepage gebruikt PNG- en JPEG-bestanden kleiner dan 10 MB. Je demobestand blijft in je browser. In een winkel controleert Insignia de bestanden en bewaart het origineel voor productie.',
      ),
      links.home + '#demo',
      t('Try the demo', 'Probeer de demo'),
    ],
    [
      'orders',
      'files',
      t('Orders and downloads', 'Bestellingen en downloads'),
      t(
        'Open Orders in Insignia and select the order to download the original artwork or production sheet. Check the quantities and any warnings on the sheet before starting production.',
        'Open Bestellingen in Insignia en kies de bestelling om het originele ontwerpbestand of het productieblad te downloaden. Controleer de aantallen en eventuele waarschuwingen op het blad voordat je begint.',
      ),
      t(
        'If you ordered from a store and need to change your design or ask about delivery, contact that store directly. The store manages your order.',
        'Heb je bij een winkel besteld en wil je je ontwerp wijzigen of iets vragen over de levering? Neem rechtstreeks contact op met die winkel. De winkel beheert je bestelling.',
      ),
      links.home + '#faq',
      t('Common questions', 'Veelgestelde vragen'),
    ],
    [
      'large-orders',
      'files',
      t('Large orders', 'Grote bestellingen'),
      t(
        'Shopify limits how many of one item a customer can add to the cart. In newer stores this is often 50. To change it, open Settings in Shopify and choose Checkout.',
        'Shopify beperkt hoeveel stuks van één artikel een klant in de winkelwagen kan leggen. Bij nieuwere winkels is dat vaak 50. Wil je dit aanpassen? Open Instellingen in Shopify en kies Checkout.',
      ),
      t(
        'With Insignia, one cart can hold 32 different colour and size combinations and 10,000 customized items in total. Customers who need more can place a second order.',
        'Met Insignia passen er 32 verschillende combinaties van kleur en maat en in totaal 10.000 gepersonaliseerde artikelen in één winkelwagen. Heeft een klant meer nodig, dan kan die een tweede bestelling plaatsen.',
      ),
    ],
  ];
  return (
    <main class="document" id="main">
      <div class="page-title">
        <div class="wrap">
          <h1>{t('Support centre', 'Hulp en contact')}</h1>
          <p>
            {t(
              'Help with your Shopify store, artwork and orders.',
              'Hulp bij je Shopify-winkel, ontwerpen en bestellingen.',
            )}
          </p>
        </div>
      </div>
      <div class="wrap reading">
        <nav class="toc" aria-label={t('Topics', 'Onderwerpen')}>
          <p>{t('Topics', 'Onderwerpen')}</p>
          <ol>
            {guides.map(([id, , title]) => (
              <li>
                <a href={'#' + id}>{title}</a>
              </li>
            ))}
            <li>
              <a href="#contact">Contact</a>
            </li>
          </ol>
        </nav>
        <article>
          {guides.map(([id, icon, title, one, two, href, label]) => (
            <section>
              <h2 id={id}>
                <I n={icon} />
                {title}
              </h2>
              <p>{one}</p>
              <p>{two}</p>
              {href && (
                <a class="guide-link" href={href}>
                  {label}
                  <I n="arrow" />
                </a>
              )}
            </section>
          ))}
          <section class="contact">
            <h2 id="contact">{t('Contact Insignia', 'Neem contact op')}</h2>
            <p>
              {t(
                'Tell us which step you’re on and what happened. Please leave out customer details and artwork.',
                'Vertel bij welke stap je bent en wat er gebeurde. Stuur geen klantgegevens of ontwerpbestanden mee.',
              )}
            </p>
            <a class="guide-link" href="mailto:insignia@optidigi.nl">
              <I n="mail" />
              insignia@optidigi.nl
            </a>
          </section>
        </article>
      </div>
    </main>
  );
}
