import { useRef } from 'preact/hooks';
import { Button } from './button';
import { prepareMerchant } from './merchant/demo';
import { I, type Translate } from './navigation';
import { samples, shirts } from './product';

export type SetupProps = { t: Translate; openMerchant: () => void };

/** A still example of the merchant's product editor, with a button that opens the demo. */
export function Setup({ t, openMerchant }: SetupProps) {
  const button = useRef<HTMLButtonElement>(null);
  const editor = `/assets/editor-${t('en', 'nl')}`;
  return (
    <section id="setup" class="block">
      <div class="wrap">
        <h2 class="headline">
          {t('Your product.', 'Jouw product.')} <em>{t('Your rules.', 'Jouw regels.')}</em>
        </h2>
        <p class="sub">
          {t(
            'Decide where artwork goes, which sizes you offer and what they cost.',
            'Bepaal waar het ontwerp komt, welke formaten je aanbiedt en wat ze kosten.',
          )}
        </p>
        <Button
          white
          class="launch"
          ref={button}
          onPointerEnter={prepareMerchant}
          onFocus={prepareMerchant}
          onClick={openMerchant}
        >
          <I n="expand" />
          {t('Try the editor', 'Probeer de editor')}
        </Button>
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: the button above does the same for the keyboard. */}
        <div
          class="stage"
          role="img"
          aria-label={t(
            'The product editor in Insignia: a T-shirt with an artwork area on the chest, its placements on the left and its settings on the right. In front of it the finished shirt with a printed logo.',
            'De producteditor in Insignia: een T-shirt met een ontwerpgebied op de borst, links de decoratieplekken en rechts de instellingen. Ervoor het shirt met het gedrukte logo.',
          )}
          onPointerEnter={prepareMerchant}
          onClick={() => {
            // The dialog gives the focus back to the button when it closes.
            button.current?.focus();
            openMerchant();
          }}
        >
          <picture>
            <source
              media="(max-width: 620px)"
              type="image/avif"
              srcset={`${editor}-phone.avif`}
              width="760"
              height="1364"
            />
            <source
              type="image/avif"
              srcset={`${editor}.avif 1200w, ${editor}-large.avif 2400w`}
              sizes="min(89vw, 1190px)"
            />
            <img src={`${editor}.webp`} width="1200" height="694" alt="" loading="lazy" draggable={false} />
          </picture>
          <div class="finished">
            <img src={shirts[2]} alt="" loading="lazy" draggable={false} />
            <img src={samples[0].url} alt="" loading="lazy" draggable={false} />
          </div>
        </div>
      </div>
    </section>
  );
}
