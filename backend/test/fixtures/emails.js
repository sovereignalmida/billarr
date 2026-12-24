// Made-up bill emails for ingest tests (no real people or account numbers).
const crlf = (s) => s.replace(/\r?\n/g, '\r\n');

const msg = ({ id, from, to = 'bills@example.home', subject, date = 'Tue, 15 Dec 2026 09:00:00 +0000', body, html = null, extraHeaders = '' }) => {
  if (html) {
    return crlf(`From: ${from}
To: ${to}
Subject: ${subject}
Date: ${date}
Message-ID: <${id}@fixtures.test>
MIME-Version: 1.0
${extraHeaders}Content-Type: text/html; charset=utf-8
Content-Transfer-Encoding: 8bit

${html}
`);
  }
  return crlf(`From: ${from}
To: ${to}
Subject: ${subject}
Date: ${date}
Message-ID: <${id}@fixtures.test>
MIME-Version: 1.0
${extraHeaders}Content-Type: text/plain; charset=utf-8
Content-Transfer-Encoding: 8bit

${body}
`);
};

module.exports = {
  // 1. Plain amount in the body (US utility).
  statementEn: msg({
    id: 'stmt-en-1',
    from: 'Bright Power <billing@brightpower.example>',
    subject: 'Your bill is ready',
    body: `Hello,

Your December statement for account ending 4821 is ready.

Amount due: $142.37
Payment due date: 01/12/2027

Log in to pay online.`,
  }),

  // 2. Portuguese utility invoice, EUR, day-first dates.
  faturaPt: msg({
    id: 'fatura-pt-1',
    from: 'Águas do Oeste <faturas@aguasoeste.example>',
    subject: 'A sua fatura de dezembro está disponível',
    body: `Caro cliente,

A sua nova fatura já está disponível.

Valor a pagar: 1.234,56 €
Data limite de pagamento: 05/01/2027

Referência Multibanco: 12345 678 901`,
  }),

  // 3. Payment receipt.
  paymentEn: msg({
    id: 'pay-en-1',
    from: 'Bright Power <noreply@brightpower.example>',
    subject: 'Thank you for your payment',
    body: `We received your payment of $142.37 on December 20, 2026.
Confirmation number: BP-55120.`,
  }),

  // 4. Past-due notice.
  pastDueEn: msg({
    id: 'pastdue-en-1',
    from: 'Bright Power <billing@brightpower.example>',
    subject: 'FINAL NOTICE: your account is past due',
    body: `Your account is past due. To avoid disconnection, pay $284.74 by January 5, 2027.`,
  }),

  // 5. "Log in to view": no amount.
  loginToView: msg({
    id: 'login-1',
    from: 'Fiber Net <statements@fibernet.example>',
    subject: 'Your statement is now available',
    body: `Your statement is now available. Log in to your account to view it.`,
  }),

  // 6. Forwarded by hand from Gmail in Portuguese.
  forwardedPt: msg({
    id: 'fwd-pt-1',
    from: 'Casa Owner <owner@personal.example>',
    subject: 'Fwd: Fatura disponível',
    body: `Ver em baixo.

---------- Mensagem encaminhada ---------
De: Luz Elétrica <faturacao@luzeletrica.example>
Date: seg., 14/12/2026 às 10:12
Subject: Fatura disponível
To: <owner@personal.example>

A sua fatura no valor de 66,69 € está disponível. Vencimento: 29/12/2026.`,
  }),

  // 6b. A forward of a forward (vendor → partner → owner → Billkeep), in
  // Proton's layout: the vendor only appears in an "On ... wrote:" line.
  forwardedTwice: msg({
    id: 'fwd-twice-1',
    from: 'Casa Owner <owner@personal.example>',
    subject: 'Fw: Fatura de dezembro - Conta 12345678',
    body: `------- Forwarded Message -------
From: Partner <partner@personal.example>
Date: On Sunday, December 20th, 2026 at 11:48 AM
Subject: Fw: Fatura de dezembro - Conta 12345678
To: Casa Owner <owner@personal.example>

> Sent from my phone.
>
> -------- Original Message --------
> On Sunday, 12/20/26 at 11:34 apoio@telco.example wrote:
>
>> Fatura Eletrónica
>>
>> Valor a pagar: 80,45 EUR
>> Data limite de pagamento: 08/01/2027`,
  }),

  // 7. HTML-only, with a tracking pixel and a script.
  htmlOnly: msg({
    id: 'html-1',
    from: 'Stream Box <billing@streambox.example>',
    subject: 'Your invoice',
    html: `<html><body><script>alert(1)</script>
<p>Thanks for being a member.</p>
<table><tr><td>Total due</td><td>€ 12,99</td></tr><tr><td>Due on</td><td>2027-01-03</td></tr></table>
<img src="https://track.streambox.example/pixel.gif" width="1" height="1">
<a href="https://streambox.example/account" onclick="steal()">Account</a>
</body></html>`,
  }),
};
