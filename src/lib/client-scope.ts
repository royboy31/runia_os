// The ONLY way client pages read or change data. Every call is bound to the client of the
// logged-in user (from the server session), never to an id taken from the URL or a form.
// A client therefore cannot see another client's data, even by editing a URL.
// Calls not attributed to a client yet (client_id NULL) are never returned here.
// Covered by tests/isolation.test.ts: add a test there for every new method.

import type { Db } from "./db.ts";
import type { SessionUser } from "./auth.ts";
import type { Range } from "./time.ts";
import { callsPerDay, campaignTargets, emailTotals, lemlistCampaigns, meetingVerdicts, monthlyTotals, phoneTotals } from "./reporting.ts";
import { getProspect, listProspects, prospectCounts, type ProspectQuery } from "./prospects.ts";
import { countAwaitingFeedback, getMeeting, listFollowUps, listMeetings, prospectHistory, setMeetingFeedback } from "./meetings.ts";

export class ForbiddenScope extends Error {}

export function clientScope(db: Db, user: SessionUser | null) {
  if (!user || user.role !== "client" || !user.clientId) throw new ForbiddenScope("clientScope requires a logged-in client user");
  const clientId = user.clientId;

  return {
    clientId,

    /**
     * The user's client. An archived client (mission over) is still returned: Roy (kickoff, 08/12) wants
     * the contacts and results to stay available after the mission. To cut access, deactivate the users.
     */
    client() {
      return db
        .prepare("SELECT id, name, mission_start_date, status, show_timeline FROM clients WHERE id = ?")
        .bind(clientId)
        .first<{ id: string; name: string; mission_start_date: string | null; status: "active" | "archived"; show_timeline: number }>();
    },

    async missionSteps() {
      const { results } = await db
        .prepare("SELECT id, position, label, done_at FROM mission_steps WHERE client_id = ? ORDER BY position")
        .bind(clientId)
        .all<{ id: string; position: number; label: string; done_at: string | null }>();
      return results;
    },

    meetings(opts: { when?: "upcoming" | "past" | "all"; limit?: number; prospectId?: string } = {}) {
      return listMeetings(db, { clientId, when: opts.when, limit: opts.limit, prospectId: opts.prospectId });
    },

    prospects(q: ProspectQuery = {}) {
      return listProspects(db, clientId, q);
    },

    prospectCounts(q: Omit<ProspectQuery, "filter" | "page"> = {}) {
      return prospectCounts(db, clientId, q);
    },

    prospect(prospectId: string) {
      return getProspect(db, clientId, prospectId);
    },

    meeting(meetingId: string) {
      return getMeeting(db, clientId, meetingId);
    },

    setMeetingFeedback(meetingId: string, input: { qualification: string; reason: string; attendance: string; note: string }) {
      return setMeetingFeedback(db, clientId, meetingId, input);
    },

    awaitingFeedback() {
      return countAwaitingFeedback(db, clientId);
    },

    prospectHistory(prospectId: string) {
      return prospectHistory(db, clientId, prospectId);
    },

    followUps(kind: "callback" | "email_request") {
      return listFollowUps(db, clientId, kind);
    },

    emailTotals(range: Range, campaignId?: string) {
      return emailTotals(db, clientId, range, campaignId);
    },

    phoneTotals(range: Range, campaignId?: string) {
      return phoneTotals(db, clientId, range, campaignId);
    },

    meetingVerdicts(range: Range, campaignId?: string) {
      return meetingVerdicts(db, clientId, range, campaignId);
    },

    monthlyTotals(months: string[], campaignId?: string) {
      return monthlyTotals(db, clientId, months, campaignId);
    },

    callsPerDay(range: Range, campaignId?: string) {
      return callsPerDay(db, clientId, range, campaignId);
    },

    campaigns() {
      return lemlistCampaigns(db, clientId);
    },

    campaignTargets() {
      return campaignTargets(db, clientId);
    },
  };
}

export type ClientScope = ReturnType<typeof clientScope>;
