# Email ingest

Billkeep can read a mailbox you forward bill emails to. New mail lands in the **Inbox**, where you check what Billkeep found (the account, the kind of email, the amount and due date) and apply it as a statement, a payment or a past-due notice. **Nothing changes a balance until you apply it.**

No model or GPU is involved: matching and the amount/due-date suggestions are plain rules, in English and Portuguese.

## 1. Set a secret key

The mailbox password is stored encrypted. Add a key to the backend's environment (16 characters or more) and keep it: if it changes, you re-enter the mailbox password.

```yaml
services:
  backend:
    environment:
      - BILLKEEP_SECRET_KEY=paste-the-output-of-openssl-rand-hex-32
```

Restart the backend after adding it. Without the key, Settings → Email says so and won't save a password.

## 2. Pick a mailbox

Use a mailbox that only receives bills. Billkeep reads every unseen message in the folder you choose.

- **A dedicated address** (`bills@yourdomain`, or a new Gmail/Outlook account) is the simplest. Point the billing email on each vendor account at it, or forward to it.
- **A Gmail filter** from your main inbox: Settings → Forwarding → add the bills address, then a filter (`from:(@vendor1.com OR @vendor2.pt)`) that forwards to it. Auto-forwarded mail keeps the vendor as the sender, so matching just works.
- **Forwarding by hand** also works: Billkeep reads the "Forwarded message" block (Gmail and Apple Mail in English or Portuguese, and Outlook) and matches on the original sender.

### Gmail

1. Turn on 2-Step Verification for the account.
2. Create an **app password** (Google Account → Security → App passwords). Use it instead of the account password.
3. Server `imap.gmail.com`, port `993`, TLS on, username = the full address.

Other providers: Outlook/Hotmail `outlook.office365.com:993`, iCloud `imap.mail.me.com:993` (app-specific password), Fastmail `imap.fastmail.com:993`.

## 3. Connect it

As an admin, open **Settings → Email**:

| Field | |
|---|---|
| IMAP server, Port, Use TLS | From your provider (above). |
| Username, Password | The password is never shown again. Type a new one to replace it. |
| Folder | Usually `INBOX`. |
| Move handled mail to | Optional folder (e.g. `Billkeep`, which must exist). Empty = mark as read and leave it. |
| Check every (minutes) | Default 10. |
| Check this mailbox automatically | Turn on once Test connection works. |

**Test connection** shows how many messages and unread messages the folder has. **Check now** fetches immediately. Billkeep only looks at **unread** mail, up to 50 per check. A message it couldn't store stays unread and is retried.

If Telegram is set up, each check that brings new mail sends one message: "📬 3 bill emails to review".

## 4. Review the Inbox

- **To review**: everything new. Emails marked *Unmatched* aren't linked to an account yet.
- Pick the account and, the first time, whether to remember the sender's address, the whole domain, or nothing. Later emails from that sender match on their own, and any waiting mail from the same sender is linked too. Sender rules are listed (and removable) on the account page.
- Choose **Bill / statement**, **Payment** or **Past-due notice**. The form is pre-filled from the email. Check the numbers, then apply.
- **Past-due notice** marks the account *At risk* (shown on Accounts, the account page and in Telegram reminders) until a statement or payment applied from the Inbox leaves nothing past due, or you clear it on the account page.
- **Ignore** anything that isn't a bill (newsletters, "your statement is ready, log in to view"). Errors can be retried.

You can also drop saved `.eml` files in with **Upload .eml** without connecting a mailbox.

## Privacy

- Raw emails are kept in `data/inbox/<year>/<month>/` next to the database, readable only by the backend user. They are not part of `/api/backup`; back up the `data/` folder to keep them.
- Emails are shown with scripts and remote images removed, inside a sandboxed frame, so opening one doesn't tell the sender you read it.
- Unmatched mail never creates accounts or touches balances, which keeps bill-shaped phishing out of your ledger.
