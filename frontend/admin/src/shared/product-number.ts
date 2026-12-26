export const productNumber = (id: string) => /^gid:\/\/shopify\/Product\/([1-9][0-9]*)$/.exec(id)?.[1];
