/** The demo that a link on another page opens here. The statistics load this too, so that it leaves the address before they read it. */
export const askedDemo = import.meta.env.SSR ? null : take();
function take() {
  const address = new URL(location.href);
  const demo = address.searchParams.get('demo');
  if (demo !== null) {
    address.searchParams.delete('demo');
    history.replaceState(history.state, '', address);
  }
  return demo;
}
