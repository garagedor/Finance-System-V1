import "../arena-admin.css";
import { readSession, hasPermission } from "@/lib/rbac";
import { BackLink, PageHeader } from "../../_components/page-helpers";
import ReviewQueue from "./ReviewQueue";

export const dynamic = "force-dynamic";

export default async function ArenaReviewPage() {
  const session = await readSession();
  const allowed = hasPermission(session, "arena:console:view");
  return (
    <div className="portal-page arena-admin">
      <BackLink href="/portal/arena" label="Arena Control Center" />
      <PageHeader
        kicker="317 Live Arena"
        title="Data review"
        subtitle="Jobs that may have been entered twice, and technician names that aren't linked to a person. Your answers decide what the Arena counts; they never change a CRM job or any money."
      />
      {allowed ? (
        <ReviewQueue />
      ) : (
        <div className="portal-alert portal-alert-warn" style={{ maxWidth: 560 }}>
          <strong>Restricted.</strong> Your account doesn&apos;t have access to the Arena review queue.
        </div>
      )}
    </div>
  );
}
