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
  const all = t('All', 'Alle');
  const later = t('Artwork after checkout', 'Ontwerp na het afrekenen');
  const everyPlan = [true, true, true];
  const onlyPro = [false, false, true];
  const groups: [heading: string, rows: [label: string, perPlan: (string | boolean)[]][]][] = [
    [
      t('For your shoppers', 'Voor je klanten'),
      [
        [t('Live preview on your own product photos', 'Live voorbeeld op je eigen productfoto’s'), everyPlan],
        [t('Choice of position and size', 'Keuze uit posities en formaten'), everyPlan],
        [t('Moving the artwork where you allow it', 'Ontwerp verschuiven waar jij dat toestaat'), everyPlan],
        [t('SVG, PNG and JPEG uploads up to 20 MB', 'SVG-, PNG- en JPEG-bestanden tot 20 MB'), everyPlan],
        [
          t(
            'Dimensions in cm and a low resolution warning on measured products',
            'Bij opgemeten producten: afmetingen in cm en een waarschuwing bij lage resolutie',
          ),
          everyPlan,
        ],
        [t('Editing a design from the cart', 'Personalisatie aanpassen vanuit de winkelwagen'), everyPlan],
      ],
    ],
    [
      t('Setup and prices', 'Instellingen en prijzen'),
      [
        [t('Live customizable products', 'Producten met personalisatie'), ['1', all, all]],
        [t('Copy a setup to up to 100 products', 'Instellingen naar max. 100 producten kopiëren'), onlyPro],
        [t('Several print areas per product', 'Meerdere decoratieplekken per product'), everyPlan],
        [t('Your own photo for each colour or variant', 'Een eigen foto per kleur of variant'), everyPlan],
        [t('Your own decoration methods and sizes', 'Je eigen decoratiemethoden en formaten'), everyPlan],
        [
          t('A price for each print area, method and size', 'Een prijs per decoratieplek, methode en formaat'),
          everyPlan,
        ],
        [t('Preview in store before you publish', 'Voorbeeld in je webshop voordat je publiceert'), everyPlan],
      ],
    ],
    [
      t('Selling', 'Verkopen'),
      [
        [later, onlyPro],
        [t('Quantities by colour and size in one design', 'Aantallen per kleur en maat in één ontwerp'), everyPlan],
        [
          t('Shopify checkout, with your Shopify discounts', 'Afrekenen via Shopify, met je Shopify-kortingen'),
          everyPlan,
        ],
        [t('Prices in the shopper’s currency', 'Prijzen in de valuta van je klant'), everyPlan],
        [
          t(
            'Designer in English, Dutch, German, French, Spanish and Italian',
            'Designer in het Nederlands, Engels, Duits, Frans, Spaans en Italiaans',
          ),
          everyPlan,
        ],
      ],
    ],
    [
      t('Orders and production', 'Bestellingen en productie'),
      [
        [
          t(
            'Production sheets and artwork for up to 20 orders at once',
            'Productiebladen en ontwerpen van max. 20 bestellingen tegelijk',
          ),
          onlyPro,
        ],
        [t('Original artwork files for each order', 'Originele ontwerpbestanden per bestelling'), everyPlan],
        [t('A production sheet for each order', 'Een productieblad per bestelling'), everyPlan],
        [t('The design on Shopify’s order page', 'Het ontwerp op de bestelpagina van Shopify'), everyPlan],
        [
          t('No order limit and no fee per order', 'Geen limiet aan bestellingen en geen kosten per bestelling'),
          everyPlan,
        ],
      ],
    ],
  ];
  const plans: [string, string, string[]][] = [
    [
      '0',
      t('Try personalization in your store.', 'Probeer personalisatie in je winkel.'),
      [
        t('One customizable product', 'Eén product personaliseren'),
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
      [
        t('Everything in Standard', 'Alles van Standard'),
        later,
        t('Copy a setup to many products', 'Instellingen naar veel producten kopiëren'),
        t('Files for several orders at once', 'Bestanden van meerdere bestellingen tegelijk'),
      ],
    ],
  ];
  return (
    <section id="pricing" class="block">
      <div class="wrap">
        <h2 class="headline">
          {t('Simple plans.', 'Heldere prijzen.')} <em>{t('No order fees.', 'Geen orderkosten.')}</em>
        </h2>
        <p class="sub">
          {t(
            'Start free with one product. Every plan includes the live preview, original artwork files and a production sheet for each order.',
            'Begin gratis met één product. Bij elk abonnement krijg je het live voorbeeld, de originele ontwerpbestanden en een productieblad per bestelling.',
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
        <details class="compare" open>
          <summary>
            {t('Compare features', 'Vergelijk functies')}
            <I n="plus" />
          </summary>
          <table>
            <thead>
              <tr>
                <th scope="col">{t('Included', 'Inbegrepen')}</th>
                {tiers.map((tier) => (
                  <th scope="col">{tier}</th>
                ))}
              </tr>
            </thead>
            {groups.map(([heading, rows]) => (
              <tbody>
                <tr>
                  <th scope="rowgroup" colSpan={4}>
                    {heading}
                  </th>
                </tr>
                {rows.map(([label, perPlan]) => (
                  <tr>
                    <th scope="row">{label}</th>
                    {perPlan.map((value) => (
                      <td>
                        {typeof value === 'string' ? (
                          value
                        ) : (
                          <>
                            {value ? <I n="check" /> : <span aria-hidden="true">—</span>}
                            <span class="sr">{value ? t('Yes', 'Ja') : t('No', 'Nee')}</span>
                          </>
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            ))}
          </table>
        </details>
        {/* Runs before the first paint, so that nothing moves. Without JavaScript the list stays open. */}
        <script
          dangerouslySetInnerHTML={{
            __html: "document.querySelector('.compare').open = matchMedia('(min-width: 861px)').matches",
          }}
        />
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
        'Insignia isn’t in the Shopify App Store yet. Choose Request access to email us about your store. The Free plan covers one live customizable product, so you can try it before you pay.',
        'Insignia staat nog niet in de Shopify App Store. Kies Toegang aanvragen om ons te mailen over je winkel. Met Free kunnen klanten één product personaliseren, zodat je Insignia eerst gratis kunt uitproberen.',
      ),
    ],
    [
      t('Can I use my own products and make them myself?', 'Kan ik mijn eigen producten gebruiken en zelf produceren?'),
      t(
        'Yes. You choose which products in your store shoppers can customize, and you or your production partner make and ship the orders. Insignia gives you the artwork and a production sheet, but doesn’t print or ship.',
        'Ja. Jij kiest welke producten klanten kunnen personaliseren, en jij of je productiepartner maakt en verstuurt de bestellingen. Insignia levert de ontwerpbestanden en een productieblad, maar produceert en verzendt niets.',
      ),
    ],
    [
      t('What do I need to set up?', 'Wat moet ik instellen?'),
      t(
        'Choose a product and its photos, then set the print areas, methods, sizes and prices. Use Preview in store to try the Designer before you publish. If you also measure the photos, shoppers see the dimensions of their design in centimetres.',
        'Kies een product en foto’s, en stel de decoratieplekken, methoden, formaten en prijzen in. Met Voorbeeld in webshop probeer je de Designer uit voordat je publiceert. Als je de foto’s ook opmeet, zien klanten de afmetingen van hun ontwerp in centimeters.',
      ),
    ],
    [
      t('Does it work with my theme?', 'Werkt het met mijn thema?'),
      t(
        'You turn on Insignia in Shopify’s theme editor, without editing code. In Horizon and Dawn, the Customize button then appears automatically. With another theme, test your product pages first; you can also place the button yourself with the app block.',
        'Je zet Insignia aan in de thema-editor van Shopify, zonder code aan te passen. In Horizon en Dawn verschijnt de knop Personaliseren dan vanzelf. Heb je een ander thema, test dan eerst je productpagina’s; je kunt de knop ook zelf plaatsen met het app-blok.',
      ),
    ],
    [
      t('Will it slow down my store?', 'Wordt mijn winkel er trager van?'),
      t(
        'Your product pages first load only a small Insignia script of at most 15 KB. The Designer itself loads when a shopper points at or presses Customize.',
        'Je productpagina’s laden eerst alleen een klein script van Insignia, van maximaal 15 KB. De Designer zelf laadt pas als een klant de knop Personaliseren aanwijst of aanklikt.',
      ),
    ],
    [
      t('Which files can shoppers upload?', 'Welke bestanden kunnen klanten uploaden?'),
      t(
        'SVG, PNG and JPEG files up to 20 MB. If you’ve measured the product photo, shoppers see a warning when the resolution of a PNG or JPEG is low for the size they chose.',
        'SVG-, PNG- en JPEG-bestanden tot 20 MB. Heb je de productfoto opgemeten, dan krijgen klanten een waarschuwing als de resolutie van een PNG of JPEG te laag is voor het gekozen formaat.',
      ),
    ],
    [
      t('What do I get for production?', 'Wat krijg ik voor de productie?'),
      t(
        'For each order you download the original files, exactly as the shopper uploaded them, and a PDF with positions, sizes, methods and quantities. Artwork is kept for up to six months after the upload. The order page shows until when.',
        'Per bestelling download je de originele bestanden, precies zoals je klant ze heeft geüpload, en een pdf met posities, formaten, methoden en aantallen. Ontwerpen blijven maximaal zes maanden na het uploaden bewaard. Op de bestelpagina zie je tot wanneer.',
      ),
    ],
    [
      t(
        'Can I charge more for a larger design or extra position?',
        'Kan ik meer rekenen voor een groter ontwerp of een extra positie?',
      ),
      t(
        'Yes. You set a price for each combination of print area, method and size, and shoppers see the total before they add to cart. Your Shopify discounts still apply.',
        'Ja. Je bepaalt de prijs per combinatie van decoratieplek, methode en formaat, en klanten zien het totaal voordat ze iets in de winkelwagen leggen. Je Shopify-kortingen blijven werken.',
      ),
    ],
    [
      t('Can customers order before their artwork is ready?', 'Kunnen klanten bestellen voordat hun ontwerp klaar is?'),
      t(
        'Yes, on Pro, for the positions you choose. Once the order is paid, Insignia emails the customer a private link to add the missing file. You can also copy that link from the order and send it yourself.',
        'Ja, met Pro, voor de posities die jij kiest. Zodra de bestelling is betaald, mailt Insignia je klant een privélink om het ontbrekende bestand toe te voegen. Je kunt die link ook uit de bestelling kopiëren en zelf versturen.',
      ),
    ],
    [
      t('How do I pay, and can I change plans or stop?', 'Hoe betaal ik, en kan ik wisselen of stoppen?'),
      t(
        'Shopify bills a paid plan every 30 days, without a fee per order. You change plans in Shopify, and existing orders and files stay available. Uninstalling ends your subscription and we then delete your store’s data, so download your artwork first.',
        'Shopify brengt een betaald abonnement elke 30 dagen in rekening, zonder kosten per bestelling. Je wisselt van abonnement in Shopify, en je bestellingen en bestanden blijven beschikbaar. Verwijder je de app, dan stopt je abonnement en wissen we je winkelgegevens, dus download eerst je ontwerpen.',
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
