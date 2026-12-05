// 📵 EXAMPLE PHONE NUMBERS ARE REFUSED BEFORE ANYTHING IS CHARGED.
//
// AbaPay's docs, SDK examples and even its own error messages used 08012345678 as the sample
// number, and agents copy examples literally. Airtime and data numbers can't be verified before
// payment, so a copied example was paid for real. On 5 Dec 2026 an outside agent paid MTN airtime to
// 08012345678 (VTpass refused it; refunded) and Airtel airtime to 08021234567 (delivered to whoever
// holds that line). These are refused now, with a message that says so, before a payment is signed.
//
// Placeholders: the last eight digits 12345678, the last seven 1234567, eight identical digits, or
// 08000000000. A real line matching one of these is possible but rare; it can still be paid in the app.

export const EXAMPLE_PHONE_HINT = '0803XXXXXXX';

/** A Nigerian phone number that is one of AbaPay's (or an obvious) placeholder numbers. */
export function isExamplePhone(raw: unknown): boolean {
  let n = String(raw ?? '').replace(/[\s\-()]/g, '');
  if (n.startsWith('+234')) n = `0${n.slice(4)}`;
  else if (/^234\d{10}$/.test(n)) n = `0${n.slice(3)}`;
  if (!/^0\d{10}$/.test(n)) return false;
  const tail8 = n.slice(3);
  return tail8 === '12345678' || n.slice(4) === '1234567' || /^(\d)\1{7}$/.test(tail8);
}

export const EXAMPLE_PHONE_MESSAGE =
  "That looks like an example phone number (e.g. from AbaPay's docs), not a real recipient. Use the recipient's actual number. Nothing was charged.";
