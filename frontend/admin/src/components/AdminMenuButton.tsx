import type { ComponentProps } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';

type Props = Omit<ComponentProps<'s-button'>, 'ref' | 'commandFor'> & {
  commandFor: string;
};

/** Polaris marks only modal openers with `aria-haspopup` and doesn't forward the attribute from its host, so it is
 * set on the rendered button. */
export default function AdminMenuButton(props: Props) {
  const host = useRef<HTMLElementTagNameMap['s-button']>(null);
  useLayoutEffect(() => {
    host.current?.shadowRoot?.querySelector('button')?.setAttribute('aria-haspopup', 'menu');
  }, []);
  return <s-button {...props} ref={host} />;
}
