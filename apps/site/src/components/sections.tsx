import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { type SectionProps, Shirt } from './artwork';
import { lessMotion, motion, slide } from './motion';
import { Access, I, type Translate } from './navigation';
import { initial, samples } from './product';

function Features({ data, t, open }: SectionProps) {
  const [step, select] = useState(0);
  const scene = useRef<HTMLDivElement>(null);
  /** Where the design was in the previous step, measured from the corner of the scene. */
  const previous = useRef<DOMRect | null>(null);
  /** The pressed step and its place on the screen. */
  const pressed = useRef<{ button: HTMLElement; top: number } | null>(null);
  function go(next: number, button: HTMLElement) {
    pressed.current = { button, top: button.getBoundingClientRect().top };
    const box = scene.current!.getBoundingClientRect();
    const logo = scene
      .current!.querySelector(':is(.blueprint, .lineup > :nth-child(2), .paper) .print img')!
      .getBoundingClientRect();
    previous.current = new DOMRect(logo.x - box.x, logo.y - box.y, logo.width, logo.height);
    select(next);
  }
  useLayoutEffect(() => {
    // On a phone the text that closes above would pull the pressed step up, sometimes out of view.
    if (pressed.current && innerWidth < 861) {
      const { button, top } = pressed.current;
      scrollBy({ top: button.getBoundingClientRect().top - top, behavior: 'instant' });
    }
    const from = previous.current;
    if (!from || lessMotion()) return;
    const box = scene.current!.getBoundingClientRect();
    from.x += box.x;
    from.y += box.y;
    for (const logo of scene.current!.querySelectorAll<HTMLElement>('.print img, .file img')) slide(logo, from, motion);
  }, [step]);
  const pages = [
    [
      'frame',
      t('Set the print area', 'Kies de decoratieplek'),
      t(
        'Use your own product photos. Choose where a logo can go, how far it can move and which sizes and methods you offer. Set a price for each combination.',
        'Gebruik je eigen productfoto’s. Bepaal waar het logo mag staan en hoeveel ruimte de klant heeft om het te verschuiven. Kies de formaten en methoden en bepaal per combinatie de prijs.',
      ),
    ],
    [
      'shirt',
      t('Preview the design before checkout', 'Laat je klant het resultaat zien'),
      t(
        'Shoppers place their artwork, then pick quantities by colour and size. On measured products, they see the print dimensions and a warning if the image resolution is low.',
        'Klanten plaatsen hun ontwerp en kiezen aantallen per kleur en maat. Heb je het product opgemeten? Dan zien ze de afmetingen van het ontwerp en een waarschuwing als de resolutie te laag is.',
      ),
    ],
    [
      'files',
      t('Send the right files to production', 'Geef de juiste bestanden door'),
      t(
        'Download the original file from the order. The production sheet shows your team what goes where, which method to use and how many items to make.',
        'Download het originele bestand bij de bestelling. Op het productieblad ziet je team welk ontwerp waar komt, welke methode nodig is en om hoeveel artikelen het gaat.',
      ),
    ],
  ];
  const front = t('Centre front', 'Middenvoor');
  const { art } = data;
  return (
    <section id="features" class="block wrap">
      <h2 class="headline">
        {t('From product page', 'Van productpagina')} <em>{t('to production.', 'tot productie.')}</em>
      </h2>
      <div class="explore">
        <div class="chooser">
          {pages.map(([icon, title, body], i) => (
            <div class={step === i ? 'current' : ''}>
              <h3>
                <button
                  type="button"
                  aria-expanded={step === i}
                  aria-controls={'details' + i}
                  onClick={(e) => go(i, e.currentTarget)}
                >
                  <I n={icon} />
                  {title}
                  <I n="arrow" />
                </button>
              </h3>
              <div id={'details' + i} hidden={step !== i}>
                <p>{body}</p>
                {i !== 0 && (
                  <button type="button" class="textAction" onClick={(e) => open(i === 1 ? 'designer' : 'sheet', e)}>
                    {i === 1 ? t('Open Designer', 'Designer openen') : t('View order files', 'Bekijk bestanden')}
                    <I n="up" />
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
        <div class={'scene scene' + step} key={step} ref={scene}>
          {step === 0 ? (
            <>
              <div class="blueprint">
                <Shirt {...data} />
                <div class="area">
                  <b>{front}</b>
                </div>
              </div>
              <div class="settings">
                <strong>
                  <I n="frame" />
                  {t('Print area', 'Decoratieplek')}
                </strong>
                <span>{front}</span>
                <div class="sizes">
                  {[12, 20, 28].map((size) => (
                    <span>{size} cm</span>
                  ))}
                </div>
              </div>
            </>
          ) : step === 1 ? (
            <>
              <div class="lineup">
                {[1, 0, 2].map((c, i) => (
                  <div>
                    <Shirt {...data} color={i === 1 ? data.color : c} />
                    <span>{['S', 'M', 'L'][i]}</span>
                  </div>
                ))}
              </div>
              <button type="button" class="access" onClick={(e) => open('designer', e)}>
                {t('Try the Designer', 'Probeer de Designer')}
                <I n="up" />
              </button>
            </>
          ) : (
            <>
              <div class="file">
                <img src={art.url} alt="" />
              </div>
              <div class="paper">
                <div class="paperhead">
                  <I n="files" />
                  {t('Production sheet', 'Productieblad')}
                </div>
                <Shirt {...data} />
                <dl>
                  <div>
                    <dt>{front}</dt>
                    <dd>{data.dimension}</dd>
                  </div>
                  <div>
                    <dt>{data.colorName} · M</dt>
                    <dd>{t('1 item', '1 artikel')}</dd>
                  </div>
                </dl>
              </div>
            </>
          )}
        </div>
      </div>
      <div class="notes">
        {[
          [
            'bag',
            t('Your Shopify checkout', 'Je eigen Shopify-checkout'),
            t(
              'Enable the app in your theme to add a Customize button to published products. Shoppers still check out through Shopify.',
              'Zet de app-embed in je thema aan. Bij gepubliceerde producten verschijnt de knop Personaliseren. Klanten rekenen af via Shopify.',
            ),
          ],
          [
            'link',
            t('Artwork after checkout', 'Ontwerp na het afrekenen'),
            t(
              'Let shoppers order first and send their file later through a private link.',
              'Laat klanten eerst bestellen en daarna hun bestand aanleveren via een privélink.',
            ),
          ],
          [
            'layers',
            t('Reuse your setup', 'Hergebruik je instellingen'),
            t(
              'Copy a setup to up to 100 products at a time. Review each draft before publishing.',
              'Kopieer je instellingen naar maximaal 100 producten tegelijk. Controleer elk concept voordat je het publiceert.',
            ),
          ],
        ].map(([icon, title, text], i) => (
          <article>
            <I n={icon} />
            <h3>
              {title}
              {i > 0 && <small>Pro</small>}
            </h3>
            <p>{text}</p>
          </article>
        ))}
      </div>
    </section>
  );
}
function Plans({ t }: { t: Translate }) {
  const tiers = ['Free', 'Standard', 'Pro'];
  const one = t('One customizable product', 'Eén product personaliseren');
  const labels = [
    t('Live customizable products', 'Producten met personalisatie'),
    t('Live preview and placement', 'Live voorbeeld en positie kiezen'),
    t('Prices by method and size', 'Prijzen per methode en formaat'),
    t('Original artwork downloads', 'Originele bestanden downloaden'),
    t('Production sheets per order', 'Productiebladen per bestelling'),
    t('Artwork after checkout', 'Ontwerp na het afrekenen'),
    t('Copy product setups', 'Productinstellingen kopiëren'),
    t('Batch production tools', 'Meerdere bestellingen tegelijk verwerken'),
  ];
  const plans: [string, string, string[]][] = [
    [
      '0',
      t('Try personalization in your store.', 'Probeer personalisatie in je winkel.'),
      [
        one,
        t('Live product preview', 'Live productvoorbeeld'),
        t('Original artwork and production sheets', 'Originele bestanden en productiebladen'),
      ],
    ],
    [
      t('49.99', '49,99'),
      t('Offer it across your catalogue.', 'Personaliseer je hele assortiment.'),
      [
        t('Everything in Free', 'Alles van Free'),
        t('All products in your store', 'Alle producten in je winkel'),
        t('No per-order fees', 'Geen kosten per bestelling'),
      ],
    ],
    [
      t('69.99', '69,99'),
      t('Process orders in batches.', 'Verwerk bestellingen in groepen.'),
      [t('Everything in Standard', 'Alles van Standard'), ...labels.slice(5)],
    ],
  ];
  return (
    <section id="pricing" class="block">
      <div class="wrap">
        <h2 class="headline">
          {t('Simple plans.', 'Vaste prijzen.')} <em>{t('No order fees.', 'Geen orderkosten.')}</em>
        </h2>
        <p class="sub">
          {t(
            'Process as many orders as you like on any plan. Shopify bills paid plans in USD every 30 days.',
            'Insignia rekent niets per bestelling en stelt geen limiet aan het aantal bestellingen. Je betaalt via Shopify in Amerikaanse dollars per 30 dagen.',
          )}
        </p>
        <div class="plans">
          {plans.map(([price, subtitle, list], index) => (
            <article>
              <h3>{tiers[index]}</h3>
              <p>{subtitle}</p>
              <div class="price">
                <strong>${price}</strong>
                <span>{index ? t('USD / 30 days', 'USD / 30 dagen') : t('Free plan', 'Gratis abonnement')}</span>
              </div>
              <ul>
                {list.map((item) => (
                  <li>
                    <I n="check" />
                    {item}
                  </li>
                ))}
              </ul>
              <Access t={t} plan={tiers[index]} />
            </article>
          ))}
        </div>
        <details class="compare">
          <summary>
            {t('Compare all plans', 'Vergelijk alle abonnementen')}
            <I n="plus" />
          </summary>
          <table>
            <thead>
              <tr>
                <th>{t('Included', 'Inbegrepen')}</th>
                {tiers.map((tier) => (
                  <th>{tier}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {labels.map((row, i) => (
                <tr>
                  <th scope="row">{row}</th>
                  {tiers.map((_, j) => (
                    <td>
                      {i === 0 ? (
                        j ? (
                          t('All', 'Alle')
                        ) : (
                          1
                        )
                      ) : i < 5 || j === 2 ? (
                        <>
                          <I n="check" />
                          <span class="sr">{t('Yes', 'Ja')}</span>
                        </>
                      ) : (
                        <>
                          <span aria-hidden="true">—</span>
                          <span class="sr">{t('No', 'Nee')}</span>
                        </>
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      </div>
    </section>
  );
}
export function Sections(props: SectionProps) {
  const { t } = props;
  // These two pictures play once, when they come into view: at 30%, just before the empty place on the shirt would show.
  // The script marks them, so that they are complete without it.
  useEffect(() => {
    if (lessMotion()) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const { isIntersecting, target } of entries) {
          if (!isIntersecting) continue;
          target.removeAttribute('data-waiting');
          observer.unobserve(target);
        }
      },
      // The margin counts pictures that a jump down the page has passed.
      { rootMargin: '99999px 0px 0px', threshold: 0.3 },
    );
    for (const picture of document.querySelectorAll('.scene, .collection')) {
      if (picture.getBoundingClientRect().top < innerHeight) continue;
      picture.setAttribute('data-waiting', '');
      observer.observe(picture);
    }
    return () => observer.disconnect();
  }, []);
  const questions = [
    [
      t('How do I get Insignia?', 'Hoe krijg ik toegang tot Insignia?'),
      t(
        'Insignia isn’t listed in the Shopify App Store yet. Choose Request access to email the team about your store.',
        'Insignia staat nog niet in de Shopify App Store. Kies Toegang aanvragen om ons te mailen over je winkel.',
      ),
    ],
    [
      t('Do I need to edit my theme?', 'Moet ik mijn thema aanpassen?'),
      t(
        'Enable the app embed in Shopify’s theme editor. It places the Customize button automatically on supported product pages. You can also add the block manually.',
        'Activeer de app-embed in de Shopify-thema-editor. De knop Personaliseren verschijnt automatisch op ondersteunde productpagina’s. Je kunt het blok ook zelf plaatsen.',
      ),
    ],
    [
      t('Which files can shoppers use?', 'Welke bestanden kunnen klanten gebruiken?'),
      t(
        'Insignia accepts SVG, PNG and JPEG files up to 20 MiB, subject to file checks. The quick demo above uses PNG and JPEG files under 10 MB and keeps them in your browser.',
        'Insignia accepteert SVG-, PNG- en JPEG-bestanden tot 20 MiB, na controle van het bestand. In de demo bovenaan kun je PNG- en JPEG-bestanden kleiner dan 10 MB gebruiken. Ze blijven in je browser.',
      ),
    ],
    [
      t('Can customers order before their artwork is ready?', 'Kunnen klanten bestellen voordat hun ontwerp klaar is?'),
      t(
        'Yes, on Pro. You choose which positions allow it. Customers can add the missing artwork through a private link without changing the order.',
        'Ja, met Pro. Jij bepaalt voor welke posities dit mag. Klanten kunnen het ontbrekende ontwerp via een privélink toevoegen zonder de bestelling te wijzigen.',
      ),
    ],
    [
      t('Can I test it on just one product?', 'Kan ik het met één product uitproberen?'),
      t(
        'Yes. Free covers one live customizable product, including the original artwork and production sheet. You can change plans through Shopify when you need more products.',
        'Ja. Met Free kunnen klanten één actief product personaliseren. Je krijgt de originele bestanden en het productieblad. Voor meer producten kun je via Shopify van abonnement wisselen.',
      ),
    ],
  ];
  return (
    <>
      <Features {...props} />
      <Plans t={t} />
      <section class="block wrap" id="faq">
        <div>
          <h2 class="headline">{t('Questions?', 'Vragen?')}</h2>
          <a href="mailto:insignia@optidigi.nl">
            <I n="mail" />
            insignia@optidigi.nl
          </a>
        </div>
        <div>
          {questions.map(([q, a]) => (
            <details>
              <summary>
                {q}
                <I n="plus" />
              </summary>
              <p>{a}</p>
            </details>
          ))}
        </div>
      </section>
      <div class="end">
        <div class="wrap">
          <div>
            <h2 class="headline">
              {t('What will your shoppers', 'Wat maken jouw klanten')} <em>{t('create?', 'ervan?')}</em>
            </h2>
            <Access t={t} />
          </div>
          <div class="collection" aria-hidden="true">
            {samples.map((a, i) => (
              <Shirt
                {...props.data}
                art={i === 1 ? props.data.art : i === 0 ? samples[1] : a}
                print={initial}
                color={i === 1 ? props.data.color : i === 0 ? 1 : 2}
              />
            ))}
          </div>
        </div>
      </div>
    </>
  );
}
