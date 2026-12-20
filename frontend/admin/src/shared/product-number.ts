/** The number in a product's Shopify ID, as admin addresses use it; undefined when the ID is not a product's. */
export const productNumber = (id: string) => /^gid:\/\/shopify\/Product\/([1-9][0-9]*)$/.exec(id)?.[1];
