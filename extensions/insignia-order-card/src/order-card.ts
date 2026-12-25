/** Everything the card on Shopify's order page shows, in the reader's language and in the words of Insignia's order page. */
export type OrderCard = {
  /** The order's page in Insignia; absent for an order that Insignia has not recorded. */
  purchaseId?: string;
  /** Shown instead of designs. */
  message?: string;
  designs: {
    title: string;
    photo?: string;
    /** Nothing of it is left to make. */
    badge?: string;
    placements: { name: string; detail: string; logo?: string; badge?: string }[];
  }[];
  /** How many more designs there are. */
  more?: string;
};
