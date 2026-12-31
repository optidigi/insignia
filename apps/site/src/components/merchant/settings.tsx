import { colorNames, methods, shirts } from '../product';
import { Decimal, Icon, Switch, Text } from './fields';
import { at, cm, complete, inside, nextName, type Rect, type Size, smallest } from './model';
import type { Part, Selected } from './state';

function ArtworkArea({ t, placement, editor }: Selected) {
  const { area } = placement;
  const field = (key: keyof Rect, label: string) => (
    <Decimal
      {...{ t, label }}
      key={key}
      after="%"
      least={key === 'width' || key === 'height' ? smallest : 0}
      most={100}
      value={area[key]}
      change={(value) => editor.patch({ area: inside({ ...area, [key]: value }) }, key)}
    />
  );
  return (
    <section>
      <h4>{t('Artwork area', 'Ontwerpgebied')}</h4>
      <p>{t('Shared artwork area', 'Gedeeld ontwerpgebied')}</p>
      <p>{t('Width and height are kept between 2% and 100%.', 'De breedte en hoogte blijven tussen 2% en 100%.')}</p>
      <div class="pair">
        {field('width', t('Width', 'Breedte'))}
        {field('height', t('Height', 'Hoogte'))}
        {field('x', t('Center X', 'Middelpunt X'))}
        {field('y', t('Center Y', 'Middelpunt Y'))}
      </div>
      <p class="measured">
        {t('Estimated size ≈ ', 'Geschat formaat ≈ ')}
        {cm(t, area)}
      </p>
      <Switch
        label={t('Allow customers to move artwork', 'Klanten toestaan het ontwerp te verplaatsen')}
        details={t(
          'Customers can move artwork within an area you define. Sizes and prices stay the same.',
          'Klanten kunnen het ontwerp verplaatsen binnen een gebied dat jij instelt. Formaten en prijzen blijven gelijk.',
        )}
        checked={placement.movable}
        change={(movable) => editor.patch({ movable })}
      />
      {placement.movable && (
        <div class="badged">
          {t('Movement area', 'Bewegingsgebied')} <span>{t('Area set', 'Gebied ingesteld')}</span>
        </div>
      )}
    </section>
  );
}
function Sizes({ t, placement, editor }: Selected) {
  const { area, sizes } = placement;
  const unnamed = t('Unnamed size', 'Naamloos decoratieformaat');
  const change = (index: number, part: Partial<Size>, step: string) =>
    editor.patch({ sizes: sizes.map((size, i) => (i === index ? { ...size, ...part } : size)) }, step + index);
  return (
    <section>
      <h4>{t('Decoration sizes', 'Decoratieformaten')}</h4>
      <p>
        {t(
          '100% is the maximum size within this artwork area. These are not item sizes.',
          '100% is het maximale formaat binnen dit ontwerpgebied. Dit zijn geen productmaten.',
        )}
      </p>
      <div class="scale names" aria-hidden="true">
        <span>{t('Size name', 'Naam van decoratieformaat')}</span>
        <span>{t('Scale (%)', 'Schaal (%)')}</span>
      </div>
      {sizes.map(({ name, percent }, i) => (
        <div class="scale" key={i}>
          <Text
            quiet
            label={t('Size name', 'Naam van decoratieformaat')}
            value={name}
            onInput={(e) => change(i, { name: e.currentTarget.value }, 'size')}
          />
          <Decimal
            t={t}
            quiet
            label={`${t('Scale (%)', 'Schaal (%)')}: ${name || unnamed}`}
            least={1}
            most={100}
            value={percent}
            change={(value) => change(i, { percent: value! }, 'scale')}
          />
          <button
            type="button"
            class="plain"
            aria-pressed={editor.sample === i}
            aria-label={t(`Preview ${name || unnamed}`, `Voorbeeld van ${name || unnamed} bekijken`)}
            onClick={() => editor.setSample(editor.sample === i ? undefined : i)}
          >
            <Icon n="view" />
          </button>
          <button
            type="button"
            class="plain"
            disabled={sizes.length === 1}
            aria-label={t(`Remove ${name || unnamed}`, `${name || unnamed} verwijderen`)}
            onClick={() => editor.patch({ sizes: sizes.filter((_, index) => index !== i) })}
          >
            <Icon n="remove" />
          </button>
          <p>{cm(t, area, percent)}</p>
        </div>
      ))}
      <button
        type="button"
        class="plain"
        onClick={() => {
          let percent = Math.max(1, Math.floor(Math.min(...sizes.map((size) => size.percent)) / 2));
          while (sizes.some((size) => size.percent === percent)) percent++;
          editor.patch({
            sizes: [...sizes, { name: nextName(t('Size', 'Decoratieformaat'), sizes), percent, prices: {} }],
          });
        }}
      >
        <Icon n="plus" />
        {t('Add size', 'Decoratieformaat toevoegen')}
      </button>
    </section>
  );
}
function Methods({ t, placement, editor }: Selected) {
  const { sizes } = placement;
  return (
    <section>
      <h4>{t('Decoration methods', 'Decoratiemethoden')}</h4>
      <p>{t('Choose what customers can use here.', 'Kies welke opties klanten hier kunnen gebruiken.')}</p>
      {methods.map(({ id, label }) => {
        const ticked = placement.methods.includes(id);
        return (
          <div class="method" key={id}>
            <label class="tick">
              <input
                type="checkbox"
                checked={ticked}
                onChange={() =>
                  editor.patch({
                    methods: methods
                      .map((method) => method.id)
                      .filter((other) => (other === id ? !ticked : placement.methods.includes(other))),
                  })
                }
              />
              {t(...label)}
            </label>
            {ticked ? (
              <>
                {sizes.map(({ name, prices }, i) => (
                  <div class="cost" key={i}>
                    <span aria-hidden="true">{name}</span>
                    <Decimal
                      t={t}
                      quiet
                      digits={2}
                      before="€"
                      label={`${t(...label)}: ${t(`Price for ${name}`, `Prijs voor ${name}`)}`}
                      value={prices[id] == null ? null : prices[id] / 100}
                      change={(value) =>
                        editor.patch(
                          {
                            sizes: sizes.map((size, index) =>
                              index === i
                                ? {
                                    ...size,
                                    prices: { ...prices, [id]: value === null ? null : Math.round(value * 100) },
                                  }
                                : size,
                            ),
                          },
                          `price ${id} ${i}`,
                        )
                      }
                    />
                  </div>
                ))}
                <p>
                  {t(
                    'Per item, at this placement. Leave blank to exclude a size; enter 0 for free.',
                    'Prijs per artikel op deze decoratieplek. Laat de prijs leeg om een formaat niet aan te bieden; vul 0 in om het gratis aan te bieden.',
                  )}
                </p>
              </>
            ) : (
              <p>{t('Set prices for each decoration size.', 'Stel prijzen in voor elk decoratieformaat.')}</p>
            )}
          </div>
        );
      })}
      <p>
        {t(
          'Prices are in your store currency. Shoppers who pay in another currency see them converted at Shopify’s rate.',
          'Prijzen zijn in de valuta van je winkel. Klanten die in een andere valuta betalen, zien ze omgerekend tegen de koers van Shopify.',
        )}
      </p>
    </section>
  );
}
function LaterOption({ t, placement, editor }: Selected) {
  return (
    <section>
      <h4>{t('Customer options', 'Keuzes voor klanten')}</h4>
      <Switch
        label={t('Allow orders without artwork', 'Bestellen zonder ontwerp toestaan')}
        details={t(
          'When enabled and published, customers can order before artwork is ready. You can add the artwork to the order after purchase.',
          'Als deze optie is ingeschakeld en gepubliceerd, kunnen klanten bestellen voordat het ontwerp klaar is. Je kunt het ontwerp na aankoop aan de bestelling toevoegen.',
        )}
        checked={placement.later}
        change={(later) => editor.patch({ later })}
      />
    </section>
  );
}
export function ViewSettings({ t, editor, add }: Part & { add: () => void }) {
  const { setup, color, setColor } = editor;
  return (
    <>
      <div class="heading">
        <h3>
          <Icon n="image" />
          <span>{setup.view || t('Unnamed view', 'Naamloos aanzicht')}</span>
        </h3>
      </div>
      <div class="scroll">
        <section>
          <Text
            label={t('View name', 'Naam van aanzicht')}
            most={60}
            value={setup.view}
            onInput={(e) => editor.set({ ...setup, view: e.currentTarget.value }, 'view')}
          />
          <p>
            {t(
              'Shoppers see this name as written. For example, Front or Back.',
              'Klanten zien deze naam precies zo, bijvoorbeeld Voorkant of Achterkant.',
            )}
          </p>
          <p class="strong">
            {t(
              'Select a placement to edit its artwork area and decoration methods.',
              'Selecteer een decoratieplek om het ontwerpgebied en de decoratiemethoden te bewerken.',
            )}
          </p>
          <button type="button" class="soft" onClick={add}>
            <Icon n="plus" />
            {t('Add placement', 'Decoratieplek toevoegen')}
          </button>
        </section>
        <section>
          <h4>{t('Photos', 'Foto’s')}</h4>
          <div class="photos">
            {colorNames.map((name, i) => (
              <button type="button" key={name[0]} aria-pressed={color === i} onClick={() => setColor(i)}>
                <span>
                  <img src={shirts[i]} alt="" loading="lazy" />
                  {setup.placements.map(({ id, area }) => (
                    <i key={id} style={at(area)} />
                  ))}
                </span>
                {t(...name)}
              </button>
            ))}
          </div>
        </section>
      </div>
    </>
  );
}
export function PlacementSettings({ t, placement, editor }: Selected) {
  const { setup } = editor;
  return (
    <>
      <div class="heading">
        <h3>
          <Icon n="place" />
          <span>{placement.name || t('Unnamed placement', 'Naamloze decoratieplek')}</span>
        </h3>
        {!complete(placement) && (
          <span class="problem">
            <Icon n="alert" />
            {t('Choose methods', 'Methoden kiezen')}
          </span>
        )}
      </div>
      <div class="scroll" key={placement.id}>
        <section>
          <Text
            label={t('Placement name', 'Naam van decoratieplek')}
            most={80}
            value={placement.name}
            onInput={(e) => editor.patch({ name: e.currentTarget.value }, 'name')}
          />
          <p>
            {t(
              'Shoppers see this name as written when they choose a placement.',
              'Klanten zien deze naam precies zo wanneer ze een decoratieplek kiezen.',
            )}
          </p>
        </section>
        <ArtworkArea {...{ t, placement, editor }} />
        <Sizes {...{ t, placement, editor }} />
        <Methods {...{ t, placement, editor }} />
        <LaterOption {...{ t, placement, editor }} />
        <section class="last">
          <button
            type="button"
            class="plain critical"
            onClick={() => {
              editor.set({ ...setup, placements: setup.placements.filter((entry) => entry !== placement) });
              editor.select();
            }}
          >
            <Icon n="remove" />
            {t('Remove placement', 'Decoratieplek verwijderen')}
          </button>
        </section>
      </div>
    </>
  );
}
