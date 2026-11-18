import type { OrderCreatedMessage } from '../messaging/topology';

/**
 * The "thank you for your order" e-mail.
 *
 * A plain function rather than a template engine: the project renders exactly
 * one e-mail, and a dependency that has to be configured, shipped in the Docker
 * image and kept in step with a views folder would cost more than it saves.
 * Both a text and an HTML part are produced, because a mail client that cannot
 * render HTML should still show something readable.
 */

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function money(amount: number, currency: string): string {
  return `${amount.toFixed(2)} ${currency}`;
}

export function renderOrderConfirmation(message: OrderCreatedMessage): {
  subject: string;
  text: string;
  html: string;
} {
  const subject = `Your order ${message.orderNumber} is confirmed`;

  const lines = message.items.map(
    (item) =>
      `  - ${item.productName} x${item.quantity} — ${money(
        item.unitPrice * item.quantity,
        message.currency,
      )}`,
  );

  const text = [
    `Hello ${message.customerName},`,
    '',
    'Thank you for shopping with us. We have received your order.',
    '',
    `Order number: ${message.orderNumber}`,
    `Placed at:    ${new Date(message.placedAt).toUTCString()}`,
    '',
    'What you bought:',
    ...lines,
    '',
    `Total: ${money(message.totalAmount, message.currency)}`,
    '',
    'We will e-mail you again as soon as the order is on its way.',
    'You are always welcome at our store.',
    '',
    'The Scalable Store team',
  ].join('\n');

  const rows = message.items
    .map(
      (item) => `
        <tr>
          <td style="padding:8px 0;border-bottom:1px solid #eee">
            ${escapeHtml(item.productName)}
          </td>
          <td style="padding:8px 0;border-bottom:1px solid #eee;text-align:center">
            ${item.quantity}
          </td>
          <td style="padding:8px 0;border-bottom:1px solid #eee;text-align:right">
            ${money(item.unitPrice * item.quantity, message.currency)}
          </td>
        </tr>`,
    )
    .join('');

  const html = `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:24px;background:#f6f6f4;font-family:Segoe UI,Arial,sans-serif;color:#1f2937">
    <table role="presentation" style="max-width:560px;margin:0 auto;background:#fff;border-radius:12px;padding:28px">
      <tr><td>
        <h1 style="margin:0 0 4px;font-size:22px">Thank you for your order</h1>
        <p style="margin:0 0 20px;color:#6b7280">Hello ${escapeHtml(message.customerName)}, we have received your order.</p>

        <p style="margin:0 0 4px"><strong>Order number:</strong> ${escapeHtml(message.orderNumber)}</p>
        <p style="margin:0 0 20px;color:#6b7280">${new Date(message.placedAt).toUTCString()}</p>

        <table role="presentation" style="width:100%;border-collapse:collapse;font-size:14px">
          <tr>
            <th style="text-align:left;padding-bottom:6px;border-bottom:2px solid #1f2937">Item</th>
            <th style="text-align:center;padding-bottom:6px;border-bottom:2px solid #1f2937">Qty</th>
            <th style="text-align:right;padding-bottom:6px;border-bottom:2px solid #1f2937">Amount</th>
          </tr>
          ${rows}
          <tr>
            <td colspan="2" style="padding-top:12px;text-align:right"><strong>Total</strong></td>
            <td style="padding-top:12px;text-align:right"><strong>${money(message.totalAmount, message.currency)}</strong></td>
          </tr>
        </table>

        <p style="margin:24px 0 0;color:#6b7280">
          We will e-mail you again as soon as the order is on its way.<br>
          You are always welcome at our store.
        </p>
      </td></tr>
    </table>
  </body>
</html>`;

  return { subject, text, html };
}
