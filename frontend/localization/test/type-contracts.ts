import { adminMessage, createAdminLocaleController, createAdminTranslator } from '../src/admin.js';
import { createCustomerLocaleController, createCustomerTranslator, customerMessage } from '../src/customer.js';
import { createPreactLocaleBindings } from '../src/preact.js';

const admin = createAdminTranslator('en');
const customer = createCustomerTranslator('en');
const removal = customerMessage('customer:quantities.removeQuantity', { selectionName: 'View' });
const adminBindings = createPreactLocaleBindings(createAdminTranslator);
const customerBindings = createPreactLocaleBindings(createCustomerTranslator);
const adminController = createAdminLocaleController('en');
const customerController = createCustomerLocaleController('en');

admin.t('products:actions.previewInStore');
customer.t('customer:steps.addToCart');
customer.t('customer:quantities.quantityCount', { count: 3, formattedCount: '3' });
customer.t('customer:quantities.removeQuantity', { selectionName: 'View' });
customer.t('customer:review.allCustomizedItems', { formattedCount: '9,007,199,254,740,992' });
admin.message(adminMessage('products:actions.selectProduct', { productName: 'Hoodie' }));
customer.message(removal);

// @ts-expect-error Interpolation values are required.
customer.t('customer:quantities.useWholeNumbers');
// @ts-expect-error Count must be numeric and present for plural selection.
customer.t('customer:quantities.quantityCount', { count: 'two', formattedCount: 'two' });
// @ts-expect-error Item counts are shown grouped, so their formatted text is required too.
customer.t('customer:quantities.quantityCount', { count: 3 });
// @ts-expect-error Formatted BigInt count text remains a string.
customer.t('customer:review.allCustomizedItems', { formattedCount: 9007199254740992 });
// @ts-expect-error Admin messages are excluded from the customer entry.
customer.t('products:actions.previewInStore');
// @ts-expect-error Selection names are required.
customer.t('customer:quantities.removeQuantity');
// @ts-expect-error Descriptor parameters stay required when state stores a message.
customerMessage('customer:quantities.removeQuantity');

void admin;
void customer;
void adminBindings.LocaleProvider;
void adminBindings.useLocale;
void customerBindings.LocaleProvider;
void customerBindings.useLocale;
void adminController;
void customerController;
