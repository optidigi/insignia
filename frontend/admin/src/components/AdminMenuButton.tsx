import type { ComponentProps } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';

type Props = Omit<ComponentProps<'s-button'>, 'ref' | 'commandFor'> & {
  /** Id of the `s-menu` this button opens. */
  commandFor: string;
};

/**
 * A Polaris button that opens an `s-menu`. Polaris announces whether the menu is open, but only marks buttons that open
 * a modal with `aria-haspopup`, and it does not forward the attribute from its host. So it is set on the rendered
 * button, which Polaris keeps across updates. Buttons in a title bar slot are drawn by Shopify and gain nothing here.
 */
export default function AdminMenuButton(props: Props) {
  const host = useRef<HTMLElementTagNameMap['s-button']>(null);
  useLayoutEffect(() => {
    host.current?.shadowRoot?.querySelector('button')?.setAttribute('aria-haspopup', 'menu');
  }, []);
  return <s-button {...props} ref={host} />;
}
