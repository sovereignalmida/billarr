const { getDaysUntilDue } = require('./utils/dates');
const TelegramBotService = require('./services/telegramBotService');
const { escapeHtml } = TelegramBotService;

/*
 * BILLKEEP SMART NOTIFICATION SCHEDULE
 * =====================================
 * 7+ days away  → Once daily at 9am
 * 3-6 days away → Once daily at 9am
 * 1-2 days away → Twice daily at 9am + 6pm
 * Due TODAY     → Three times: 9am, 12pm, 6pm
 * OVERDUE       → Once daily at 9am (persistent reminder)
 *
 * Checker runs every 30 minutes but uses last_notified_at
 * to ensure we only send at the right times.
 */

const SCHEDULE = {
  MORNING:   9,   // 9:00 AM
  MIDDAY:   12,   // 12:00 PM
  EVENING:  18,   // 6:00 PM
};

class NotificationService {
  constructor(db, telegramBotService) {
    this.db = db;
    this.telegramBotService = telegramBotService;
    this.checkInterval = null;
  }

  // Start the scheduler - checks every 30 minutes
  start() {
    console.log('📅 Billkeep smart notification scheduler started');
    console.log('   📋 Schedule:');
    console.log('   • 7+ days: Once daily at 9am');
    console.log('   • 3-6 days: Once daily at 9am');
    console.log('   • 1-2 days: 9am + 6pm');
    console.log('   • Due today: 9am + 12pm + 6pm');
    console.log('   • Overdue: Once daily at 9am');

    // Check immediately on start
    this.checkAndNotify();

    // Then check every 30 minutes
    this.checkInterval = setInterval(() => {
      this.checkAndNotify();
    }, 30 * 60 * 1000);
  }

  stop() {
    if (this.checkInterval) {
      clearInterval(this.checkInterval);
      console.log('📅 Notification scheduler stopped');
    }
  }

  getCurrentHour() {
    return new Date().getHours();
  }

  shouldNotifyNow(daysUntilDue, lastNotifiedAt) {
    const currentHour = this.getCurrentHour();
    const now = new Date();
    const lastNotified = lastNotifiedAt ? new Date(lastNotifiedAt) : null;

    // Was last notification sent in a specific hour window today?
    const notifiedInWindow = (windowHour) => {
      if (!lastNotified) return false;
      const windowStart = new Date(now);
      windowStart.setHours(windowHour, 0, 0, 0);
      const windowEnd = new Date(now);
      windowEnd.setHours(windowHour + 1, 59, 59, 999);
      return lastNotified >= windowStart && lastNotified <= windowEnd;
    };

    // Was last notification sent today at all?
    const notifiedToday = () => {
      if (!lastNotified) return false;
      const today = new Date(now);
      today.setHours(0, 0, 0, 0);
      return lastNotified >= today;
    };

    // OVERDUE: Once daily at 9am
    if (daysUntilDue < 0) {
      if (currentHour >= SCHEDULE.MORNING && currentHour < SCHEDULE.MORNING + 2) {
        return !notifiedToday();
      }
      return false;
    }

    // DUE TODAY: 9am, 12pm, 6pm
    if (daysUntilDue === 0) {
      if (currentHour >= SCHEDULE.MORNING && currentHour < SCHEDULE.MORNING + 2) {
        return !notifiedInWindow(SCHEDULE.MORNING);
      }
      if (currentHour >= SCHEDULE.MIDDAY && currentHour < SCHEDULE.MIDDAY + 2) {
        return !notifiedInWindow(SCHEDULE.MIDDAY);
      }
      if (currentHour >= SCHEDULE.EVENING && currentHour < SCHEDULE.EVENING + 2) {
        return !notifiedInWindow(SCHEDULE.EVENING);
      }
      return false;
    }

    // 1-2 DAYS AWAY: 9am + 6pm
    if (daysUntilDue <= 2) {
      if (currentHour >= SCHEDULE.MORNING && currentHour < SCHEDULE.MORNING + 2) {
        return !notifiedInWindow(SCHEDULE.MORNING);
      }
      if (currentHour >= SCHEDULE.EVENING && currentHour < SCHEDULE.EVENING + 2) {
        return !notifiedInWindow(SCHEDULE.EVENING);
      }
      return false;
    }

    // 3+ DAYS AWAY: Once daily at 9am
    if (currentHour >= SCHEDULE.MORNING && currentHour < SCHEDULE.MORNING + 2) {
      return !notifiedToday();
    }
    return false;
  }

  async checkAndNotify() {
    try {
      console.log('🔔 Checking for bills needing reminders...');

      const settings = await this.getSettings();
      if (!settings || settings.notification_method === 'none') {
        console.log('ℹ️  Notifications disabled in settings');
        return;
      }

      const bills = await this.getBillsNeedingReminders();

      if (bills.length === 0) {
        console.log('✅ No bills need reminders right now');
        return;
      }

      console.log(`📬 Found ${bills.length} bill(s) in reminder window`);
      let notifiedCount = 0;

      for (const bill of bills) {
        const daysUntil = this.getDaysUntilDue(bill.due_date);

        // A carried-over balance escalates to the twice-daily cadence from 3 days out.
        const cadenceDays = bill.past_due_remaining > 0.005 && daysUntil > 0 && daysUntil <= 3 ? Math.min(daysUntil, 2) : daysUntil;
        if (this.shouldNotifyNow(cadenceDays, bill.last_notified_at)) {
          console.log(`📤 Sending: ${bill.vendor} (${daysUntil >= 0 ? daysUntil + ' days away' : 'OVERDUE ' + Math.abs(daysUntil) + ' days'})`);
          await this.sendNotification(bill, settings, daysUntil);
          await this.updateLastNotified(bill.id);
          notifiedCount++;
        } else {
          console.log(`⏭️  Skipping ${bill.vendor} - not in notification window`);
        }
      }

      if (notifiedCount > 0) {
        console.log(`✅ Sent ${notifiedCount} notification(s)`);
      } else {
        console.log('⏰ Bills in reminder window but outside notification hours');
      }

    } catch (error) {
      console.error('❌ Error in notification check:', error);
    }
  }

  getSettings() {
    return new Promise((resolve, reject) => {
      this.db.get('SELECT * FROM settings WHERE id = 1', [], (err, row) => {
        if (err) reject(err);
        else resolve(row);
      });
    });
  }

  getBillsNeedingReminders() {
    return new Promise((resolve, reject) => {
      this.db.all(
        // Only open cycles. Rolled-over bills are excluded, so an account that
        // has fallen behind produces one reminder for its whole balance.
        `SELECT b.*,
                b.amount - COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.bill_id = b.id), 0) AS balance,
                MAX(0, COALESCE(b.past_due_amount, 0)
                       - COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.bill_id = b.id), 0)) AS past_due_remaining,
                COALESCE((SELECT a.at_risk FROM accounts a WHERE a.id = b.account_id), 0) AS at_risk
         FROM bills b
         WHERE b.status IN ('pending', 'overdue', 'partial')
         ORDER BY b.due_date ASC`,
        [],
        (err, rows) => {
          if (err) {
            reject(err);
          } else {
            const today = new Date().toISOString().split('T')[0];
            const billsToNotify = rows.filter(bill => {
              // On hold or actively snoozed: don't nag about this bill at all
              if (bill.on_hold) return false;
              if (bill.snoozed_until && bill.snoozed_until >= today) return false;

              const daysUntil = this.getDaysUntilDue(bill.due_date);
              // Include overdue bills up to 30 days
              if (daysUntil < 0 && daysUntil >= -30) return true;
              // Past-due balances get a wider window (at least 3 days)
              const window = bill.past_due_remaining > 0.005 ? Math.max(bill.reminder_days, 3) : bill.reminder_days;
              return daysUntil >= 0 && daysUntil <= window;
            });
            resolve(billsToNotify);
          }
        }
      );
    });
  }

  updateLastNotified(billId) {
    return new Promise((resolve, reject) => {
      this.db.run(
        'UPDATE bills SET last_notified_at = CURRENT_TIMESTAMP WHERE id = ?',
        [billId],
        (err) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });
  }

  /** One batched message when a mailbox poll brings in new bill emails. */
  async notifyInbox(count) {
    const settings = await this.getSettings();
    if (!settings || !['telegram', 'all'].includes(settings.notification_method) || !settings.telegram_chat_id) return;
    const link = process.env.PUBLIC_URL ? `\n${escapeHtml(process.env.PUBLIC_URL)}` : '';
    await this.telegramBotService.sendMessage(
      settings.telegram_chat_id,
      `📬 <b>${count} bill email${count === 1 ? '' : 's'} to review</b> in the Billkeep inbox.${link}`
    );
  }

  async sendNotification(bill, settings, daysUntil) {
    if (settings.notification_method !== 'telegram' && settings.notification_method !== 'all') return;
    if (!settings.telegram_chat_id) {
      console.log('⚠️  Telegram not configured');
      return;
    }
    const message = this.formatMessage(bill, daysUntil);
    try {
      await this.telegramBotService.sendMessage(
        settings.telegram_chat_id,
        message,
        TelegramBotService.billActionKeyboard(bill)
      );
      console.log('✅ Telegram notification sent successfully');
    } catch (error) {
      console.error('❌ Failed to send Telegram notification:', error.message);
    }
  }

  formatMessage(bill, daysUntil) {
    const dueDate = new Date(bill.due_date + 'T00:00:00').toLocaleDateString('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric'
    });

    let timePhrase;
    if (daysUntil < 0) {
      timePhrase = `🔴 <b>OVERDUE by ${Math.abs(daysUntil)} day${Math.abs(daysUntil) !== 1 ? 's' : ''}</b>`;
    } else if (daysUntil === 0) {
      timePhrase = '🔴 <b>DUE TODAY</b>';
    } else if (daysUntil === 1) {
      timePhrase = '🟡 <b>Due Tomorrow</b>';
    } else if (daysUntil <= 3) {
      timePhrase = `🟠 <b>Due in ${daysUntil} days</b>`;
    } else {
      timePhrase = `🟢 Due in ${daysUntil} days`;
    }

    const amountDue = bill.balance != null ? parseFloat(bill.balance) : parseFloat(bill.amount);
    const pastDue = parseFloat(bill.past_due_remaining ?? bill.past_due_amount ?? 0);
    const paid = parseFloat(bill.amount) - amountDue;

    return `💰 <b>Bill Reminder</b>\n\n` +
      `${timePhrase}\n` +
      (bill.at_risk ? `⚠️ <b>At risk:</b> a past-due or disconnection notice arrived by email\n` : '') + `\n` +
      `<b>Vendor:</b> ${escapeHtml(bill.vendor)}\n` +
      `<b>Amount:</b> $${amountDue.toFixed(2)}` +
      (pastDue > 0 ? ` (includes $${pastDue.toFixed(2)} past due)` : '') + `\n` +
      (paid > 0.005 ? `<b>Already paid:</b> $${paid.toFixed(2)} of $${parseFloat(bill.amount).toFixed(2)}\n` : '') +
      `<b>Due Date:</b> ${dueDate}\n` +
      (bill.payment_method ? `<b>Payment:</b> ${escapeHtml(bill.payment_method)}\n` : '') +
      (bill.account_info ? `<b>Account:</b> ${escapeHtml(bill.account_info)}\n` : '') +
      (bill.notes ? `\n📝 ${escapeHtml(bill.notes)}` : '');
  }

  getDaysUntilDue(dueDate) {
    return getDaysUntilDue(dueDate);
  }
}

module.exports = NotificationService;
