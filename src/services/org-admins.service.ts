import { clerkClient } from "@clerk/express";
import { createLogger } from "../lib/logger";

const log = createLogger();

// Resolve the email addresses of an organization's admins from Clerk — the
// existing source of truth for org membership. Used to address budget alert
// emails. Best-effort: returns an empty list on any Clerk error so budget
// processing (alerts/spend) never fails because membership couldn't be read.

const ADMIN_ROLE = "org:admin";

export async function getOrgAdminEmails(orgId: string): Promise<string[]> {
  try {
    const memberships =
      await clerkClient.organizations.getOrganizationMembershipList({
        organizationId: orgId,
        limit: 500,
      });

    const emails = memberships.data
      .filter((m) => m.role === ADMIN_ROLE)
      .map((m) => m.publicUserData?.identifier)
      .filter((e): e is string => typeof e === "string" && e.length > 0);

    // De-duplicate (a user could appear once, but guard against surprises).
    return Array.from(new Set(emails));
  } catch (err) {
    log.error("org", "Failed to fetch org admin emails from Clerk", { org: orgId, error: err instanceof Error ? err.message : String(err) });
    return [];
  }
}
