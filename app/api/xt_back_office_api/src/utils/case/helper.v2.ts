import { db } from "../../configs/db";
import { AutoScheduler } from "../autoScheduler";

// -------------------------------
// Get least busy user by valid role (telesales or crm)
// -------------------------------
const getNextUser = async (role: string, excludeUserIds: string[] = []) => {
  if (!["telesales", "crm"].includes(role)) {
    console.warn(`⚠️ Invalid role "${role}" passed to getNextUser`);
    return null;
  }

  const [rows]: any = await db.query(
    `SELECT u.user_id, u.name AS user_name, COUNT(ca.assignment_id) AS total_cases
     FROM user u
     LEFT JOIN case_assignments ca ON u.user_id = ca.user_id
     WHERE u.role = ? ${excludeUserIds.length ? `AND u.user_id NOT IN (?)` : ""}
     GROUP BY u.user_id
     ORDER BY total_cases ASC
     LIMIT 1`,
    excludeUserIds.length ? [role, excludeUserIds] : [role]
  );

  if (!rows.length) return null;
  return rows[0];
};

// -------------------------------
// Get deposit count from usernames table
// -------------------------------
const getDepositCount = async (usernameId: number): Promise<number> => {
  const [rows]: any = await db.query(
    `SELECT has_deposited FROM usernames WHERE username_id = ?`,
    [usernameId]
  );
  
  if (!rows.length) return 0;
  return parseInt(rows[0].has_deposited) || 0;
};

// -------------------------------
// Get last deposit date from usernames table
// -------------------------------
const getLastDepositDate = async (usernameId: number): Promise<Date | null> => {
  const [rows]: any = await db.query(
    `SELECT last_deposit FROM usernames WHERE username_id = ?`,
    [usernameId]
  );
  
  if (!rows.length || !rows[0].last_deposit) return null;
  return new Date(rows[0].last_deposit);
};

// -------------------------------
// Auto-assign case (respect current handler)
// -------------------------------
export const autoAssignCase = async (
  caseId: number,
  currentUserId: number,
  note?: string
) => {
  const [caseRows]: any = await db.query(
    `SELECT username_id FROM cases WHERE case_id = ?`,
    [caseId]
  );
  
  if (!caseRows.length) throw new Error("Case not found");
  const caseData = caseRows[0];

  if (!caseData.username_id) {
    throw new Error("Case has no username_id reference");
  }

  // Get deposit info from usernames table
  const lastDeposit = await getLastDepositDate(caseData.username_id);
  const hasDeposited = await getDepositCount(caseData.username_id);

  // Only assign if last deposit > 7 days or no deposit
  const lastDepositDays = lastDeposit
    ? Math.floor((Date.now() - lastDeposit.getTime()) / (1000 * 60 * 60 * 24))
    : Infinity;

  if (lastDepositDays < 7) return null; // recent deposit, skip assignment

  const role = hasDeposited < 4 ? "telesales" : "crm";

  // Check current handler
  if (caseData.username_id) {
    const [currentUser]: any = await db.query(
      `SELECT role FROM user WHERE user_id = ?`,
      [caseData.username_id]
    );
    
    // Keep current handler if they have the right role
    if (currentUser.length && currentUser[0].role === role) {
      return caseData.username_id;
    }
  }

  // Get least busy user excluding previously assigned users
  const [assignedRows]: any = await db.query(
    `SELECT user_id FROM case_assignments WHERE case_id = ?`,
    [caseId]
  );
  const excludeUserIds = assignedRows.map((r: any) => r.user_id);

  const user = await getNextUser(role, excludeUserIds);
  if (!user) throw new Error(`No available user for role ${role}`);

  await db.query(
    `INSERT INTO case_assignments (case_id, user_id, assign_at, assignment_note)
     VALUES (?, ?, NOW(), ?)`,
    [caseId, user.user_id, note ?? `Auto-assigned by system (${role})`]
  );

  await db.query(
    `UPDATE cases SET username_id = ?, update_at = NOW() WHERE case_id = ?`,
    [user.user_id, caseId]
  );

  return user.user_id;
};

// -------------------------------
// Daily rotation task (7-day cycle, 21-day freeze, respect current handler)
// -------------------------------
export const dailyRotationTask = new AutoScheduler(
  async () => {
    const [rows]: any = await db.query(
      `SELECT c.case_id, c.case_status, c.update_at, c.username_id
       FROM cases c
       WHERE c.case_status IN ('pending','transferred')`
    );

    for (const c of rows) {
      if (!c.username_id) continue;

      // Get deposit info from usernames table
      const lastDeposit = await getLastDepositDate(c.username_id);
      const hasDeposited = await getDepositCount(c.username_id);

      // Skip if recent deposit (within 7 days)
      const lastDepositDays = lastDeposit
        ? Math.floor((Date.now() - lastDeposit.getTime()) / (1000 * 60 * 60 * 24))
        : Infinity;

      if (lastDepositDays < 7) continue;

      const daysSinceUpdate = Math.floor((Date.now() - new Date(c.update_at).getTime()) / (1000 * 60 * 60 * 24));
      
      // Skip if updated recently
      if (daysSinceUpdate < 7) continue;

      const role = hasDeposited < 4 ? "telesales" : "crm";

      // Get all previously assigned users
      const [assignedRows]: any = await db.query(
        `SELECT user_id FROM case_assignments WHERE case_id = ? ORDER BY assign_at ASC`,
        [c.case_id]
      );
      const assignedUserIds = assignedRows.map((r: any) => r.user_id);

      if (daysSinceUpdate >= 7 && daysSinceUpdate < 21) {
        // Rotate to next user
        const user = await getNextUser(role, assignedUserIds);
        if (user && user.user_id !== c.username_id) {
          await db.query(
            `INSERT INTO case_assignments (case_id, user_id, assign_at, assignment_note)
             VALUES (?, ?, NOW(), ?)`,
            [c.case_id, user.user_id, `7-day rotation`]
          );
          await db.query(
            `UPDATE cases SET case_status = 'transferred', username_id = ?, update_at = NOW() WHERE case_id = ?`,
            [user.user_id, c.case_id]
          );
        }
      } else if (daysSinceUpdate >= 21) {
        // Freeze after 21 days no activity
        await db.query(
          `UPDATE cases SET case_status = 'freeze', update_at = NOW() WHERE case_id = ?`,
          [c.case_id]
        );
      }
    }
  },
  {
    cronTime: process.env.ROTATION_TASK_CRON || "0 7 * * *",
    timeZone: "Asia/Phnom_Penh",
  },
  "Daily Rotation Task"
);

// -------------------------------
// Unfreeze frozen cases after 60 days
// -------------------------------
export const unfreezeCasesTask = new AutoScheduler(
  async () => {
    const [rows]: any = await db.query(
      `SELECT c.case_id, c.username_id, c.update_at
       FROM cases c
       WHERE c.case_status = 'freeze'
         AND DATE_ADD(c.update_at, INTERVAL 60 DAY) <= NOW()`
    );

    for (const c of rows) {
      if (!c.username_id) continue;

      // Get deposit info from usernames table
      const lastDeposit = await getLastDepositDate(c.username_id);
      const hasDeposited = await getDepositCount(c.username_id);

      // Skip if recent deposit
      const lastDepositDays = lastDeposit
        ? Math.floor((Date.now() - lastDeposit.getTime()) / (1000 * 60 * 60 * 24))
        : Infinity;

      if (lastDepositDays < 7) continue;

      const role = hasDeposited < 4 ? "telesales" : "crm";

      // Get all previously assigned users
      const [assignedRows]: any = await db.query(
        `SELECT user_id FROM case_assignments WHERE case_id = ?`,
        [c.case_id]
      );
      const assignedUserIds = assignedRows.map((r: any) => r.user_id);

      const user = await getNextUser(role, assignedUserIds);
      if (user) {
        await db.query(
          `INSERT INTO case_assignments (case_id, user_id, assign_at, assignment_note)
           VALUES (?, ?, NOW(), ?)`,
          [c.case_id, user.user_id, "Reassigned after 60-day freeze expired"]
        );
        await db.query(
          `UPDATE cases SET case_status = 'pending', username_id = ?, update_at = NOW() WHERE case_id = ?`,
          [user.user_id, c.case_id]
        );
      }
    }
  },
  {
    cronTime: process.env.UNFREEZE_TASK_CRON || "0 7 * * *",
    timeZone: "Asia/Phnom_Penh",
  },
  "Unfreeze Cases Task After 60 Days"
);