# Glossary

What our terms mean, so that a translation keeps the difference. The English catalogs are in `frontend/localization/src/catalogs/en/`; the [specification](../../../../docs/architecture/implementation-plan.md) defines the behaviour. The chosen words are in [languages](languages.md).

## Products and options

| Term | Meaning | Don't confuse with |
| --- | --- | --- |
| product | A Shopify product, which can have variants | One unit, the product's setup, a saved design |
| variant | One combination of option values | A colour; options can also be model, fit or material |
| option | Our own word when the store gives no name for a choice | The store's own option names and values, which stay as supplied |
| garment size | A variant's size, such as S or M | Decoration size |
| quantity | Number of product units | Number of files, positions or designs |

## Artwork and positions

| Term | Meaning | Don't confuse with |
| --- | --- | --- |
| artwork | The file a buyer or merchant adds: a logo, photo or drawing | Fine art; only logos |
| original artwork | The kept file for production. It can be unavailable although it was uploaded | Its preview |
| preview | A picture to check how it looks | The original file; an exact proof for production |
| artwork later | The merchant allows ordering now and adding artwork afterwards | Leaving out something required |
| design | The buyer's whole customization, over all positions and quantities | The file. English sometimes uses it loosely: look at the use |
| view (noun) | A side of the product, such as front or back | A page, a number of views, the action |
| view (action) | Open or look at something | The side of the product |
| placement, position | A named place for artwork, such as Left chest. Merchants see *print area* or *placement*, buyers *position* | Where the artwork sits inside its area |
| position (moving) | Where the artwork is inside its area. *Reset position* moves it back and changes nothing else | Choosing a placement |
| artwork area | The largest area for artwork, and where it may move | The photo; the size of the product |
| decoration size | A size for the artwork that the merchant defined | Garment size; the file's resolution |
| method | How it is decorated, such as embroidery. The names are the merchant's | Payment or shipping method |
| reusable method | A method in the merchant's library, used when setting up products | The method in an accepted order, which never changes |

## Actions

| Term | Meaning | Don't confuse with |
| --- | --- | --- |
| save | Keep the draft | Publishing |
| publish | Make the setup available in the shop | Saving; publishing a theme or language |
| discard | Drop unsaved changes and return to what was saved | Deleting; restoring defaults |
| remove | Take away the named thing. The consequence differs per screen, so look | Deleting history |
| restore wording | Remove the merchant's own text, so that the built-in text shows. A draft until saved | Deleting a language or Shopify's translations |
| default wording | The built-in text for that language, or English | The store's default language |
| add to cart | Put the design in the Shopify cart | Paying, ordering |
| update cart | Change a design that is already in the cart | Adding another; changing a paid order |
| review | Check the design before adding it | A product rating |

## States and prices

| Term | Meaning | Don't confuse with |
| --- | --- | --- |
| unavailable | Cannot be used here and now | No results, empty, still loading, no access, expired |
| loading, pending | Busy, or the outcome is not known yet | Success, or proof that nothing is there |
| free, no price | Costs nothing; no price is set | Each other |
| price | Per item, position, method or size, exactly as the source says | A total; an earlier price |
| language for wording | The language a merchant writes text for | The language of the merchant app, a market or a currency |

## Whose text is it

We translate our own labels, instructions, errors, fallback names and screen-reader text. Product titles, option names, and names of positions, sides, methods and files belong to the store and stay as they are, also when they look English. A default name becomes the store's own once it is saved. *Insignia* and *Shopify* are never translated.
