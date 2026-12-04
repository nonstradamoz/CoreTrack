import { FastifyPluginAsync } from 'fastify';
import {
  db,
  sprints,
  tickets,
  projects,
  users,
  ticketComments,
  dailyStandups,
  teams,
  teamMembers,
  eq,
  and,
  gte,
  lt,
  isNull,
  inArray,
  desc,
} from '@coretrack/db';
import { getCurrentUser, getUserRoleTier, getUserTeamIds } from '../auth/auth.js';

export const reportRoutes: FastifyPluginAsync = async (fastify) => {
  // 1. Sprint Burndown Chart Data
  fastify.get('/burndown', async (request, reply) => {
    const { sprintId } = request.query as { sprintId?: string };

    if (!sprintId) {
      return reply.status(400).send({ error: 'sprintId query parameter is required' });
    }

    const sprint = await db.query.sprints.findFirst({
      where: eq(sprints.id, sprintId),
    });

    if (!sprint) {
      return reply.status(404).send({ error: 'Sprint not found' });
    }

    const sprintTickets = await db
      .select({
        id: tickets.id,
        ticketKey: tickets.ticketKey,
        status: tickets.status,
        storyPoints: tickets.storyPoints,
        createdAt: tickets.createdAt,
        updatedAt: tickets.updatedAt,
      })
      .from(tickets)
      .where(eq(tickets.sprintId, sprint.id));

    const totalPoints = sprintTickets.reduce((acc, t) => acc + (t.storyPoints || 0), 0);
    const completedPoints = sprintTickets
      .filter((t) => t.status === 'DONE' || t.status === 'RESOLVED')
      .reduce((acc, t) => acc + (t.storyPoints || 0), 0);

    const startDate = sprint.startDate ? new Date(sprint.startDate) : new Date(sprint.createdAt);
    const endDate = sprint.endDate ? new Date(sprint.endDate) : new Date(startDate.getTime() + 14 * 86400000);
    const durationDays = Math.max(1, Math.round((endDate.getTime() - startDate.getTime()) / 86400000));

    // Generate daily ideal vs actual burndown series
    const dataPoints: { day: string; idealPoints: number; remainingPoints: number }[] = [];
    for (let i = 0; i <= durationDays; i++) {
      const dayDate = new Date(startDate.getTime() + i * 86400000);
      const idealPoints = Math.max(0, Math.round(totalPoints - (totalPoints / durationDays) * i));

      // In real telemetry, remainingPoints queries daily point snapshots.
      // For active sprints, interpolate current remaining points to date:
      const dayProgress = Math.min(1, i / durationDays);
      const estimatedBurned = completedPoints * dayProgress;
      const remainingPoints = Math.max(0, Math.round(totalPoints - estimatedBurned));

      dataPoints.push({
        day: dayDate.toLocaleDateString([], { month: 'short', day: 'numeric' }),
        idealPoints,
        remainingPoints,
      });
    }

    return reply.send({
      data: {
        sprint: {
          id: sprint.id,
          name: sprint.name,
          status: sprint.status,
          totalPoints,
          completedPoints,
          remainingPoints: totalPoints - completedPoints,
        },
        dataPoints,
      },
    });
  });

  // 2. Team Historical Velocity Chart Data
  fastify.get('/velocity', async (request, reply) => {
    const { projectKey } = request.query as { projectKey?: string };

    const targetProject = await db.query.projects.findFirst({
      where: projectKey ? eq(projects.key, projectKey) : undefined,
    });

    if (!targetProject) {
      return reply.status(404).send({ error: 'Project not found' });
    }

    const allSprints = await db
      .select()
      .from(sprints)
      .where(eq(sprints.projectId, targetProject.id))
      .orderBy(desc(sprints.createdAt))
      .limit(6);

    const velocityData: {
      sprintId: string;
      sprintName: string;
      status: string;
      committedPoints: number;
      completedPoints: number;
    }[] = [];

    for (const s of allSprints) {
      const sTickets = await db
        .select({
          storyPoints: tickets.storyPoints,
          status: tickets.status,
        })
        .from(tickets)
        .where(eq(tickets.sprintId, s.id));

      const committed = sTickets.reduce((acc, t) => acc + (t.storyPoints || 0), 0);
      const completed = sTickets
        .filter((t) => t.status === 'DONE' || t.status === 'RESOLVED')
        .reduce((acc, t) => acc + (t.storyPoints || 0), 0);

      velocityData.push({
        sprintId: s.id,
        sprintName: s.name,
        status: s.status,
        committedPoints: committed,
        completedPoints: completed,
      });
    }

    // Average velocity
    const completedList = velocityData.map((v) => v.completedPoints);
    const averageVelocity =
      completedList.length > 0
        ? Math.round(completedList.reduce((a, b) => a + b, 0) / completedList.length)
        : 0;

    return reply.send({
      data: {
        projectKey: targetProject.key,
        averageVelocity,
        velocityHistory: velocityData.reverse(),
      },
    });
  });

  // 3. Project Overview, Workload & SLA Compliance Report
  fastify.get('/overview', async (request, reply) => {
    const { projectKey } = request.query as { projectKey?: string };

    const targetProject = await db.query.projects.findFirst({
      where: projectKey ? eq(projects.key, projectKey) : undefined,
    });

    if (!targetProject) {
      return reply.status(404).send({ error: 'Project not found' });
    }

    const allTickets = await db.query.tickets.findMany({
      where: eq(tickets.projectId, targetProject.id),
      with: {
        assignee: { columns: { id: true, fullName: true, email: true } },
        team: { columns: { id: true, name: true, keyPrefix: true } },
      },
    });

    // Respect team task isolation for non-authority users
    let visibleTickets = allTickets;
    const caller = await getCurrentUser(request);
    if (caller) {
      const callerTierInfo = await getUserRoleTier(caller.id, targetProject.key);
      const isProjectAuthority =
        callerTierInfo.tier >= 3 ||
        targetProject.projectManagerId === caller.id ||
        targetProject.reviewerId === caller.id;
      if (!isProjectAuthority) {
        const userTeamIds = await getUserTeamIds(caller.id);
        visibleTickets = allTickets.filter((t) => !t.teamId || userTeamIds.includes(t.teamId));
      }
    }

    const now = Date.now();
    const doneStatuses = new Set(['DONE', 'RESOLVED', 'CLOSED']);
    const totalTickets = visibleTickets.length;
    let completedTickets = 0;
    let inProgressTickets = 0;
    let overdueTickets = 0;
    let breachedSlaCount = 0;
    let slaTrackedCount = 0;

    const statusMap = new Map<string, number>();
    const priorityMap = new Map<string, number>();
    const assigneeMap = new Map<
      string,
      {
        userId: string;
        fullName: string;
        email: string;
        total: number;
        completed: number;
        inProgress: number;
        inReview: number;
        blocked: number;
        overdue: number;
        storyPoints: number;
        slaTracked: number;
        slaBreached: number;
        slaComplianceRate: number;
        tickets: Array<{
          id: string;
          ticketKey: string;
          title: string;
          status: string;
          priority: string;
          storyPoints: number | null;
          dueDate: string | null;
          slaResolutionDueAt: string | null;
          isOverdue: boolean;
          isSlaBreached: boolean;
          updatedAt: string;
        }>;
      }
    >();
    const teamMap = new Map<
      string,
      { teamId: string; name: string; keyPrefix: string; total: number; completed: number; inProgress: number }
    >();

    for (const t of visibleTickets) {
      const st = t.status.toUpperCase();
      const pr = t.priority.toUpperCase();
      const isDone = doneStatuses.has(st);
      const isOverdue = !isDone && t.dueDate ? new Date(t.dueDate).getTime() < now : false;

      if (isDone) completedTickets++;
      if (st === 'IN_PROGRESS' || st === 'IN_REVIEW') inProgressTickets++;
      if (isOverdue) overdueTickets++;

      let isTicketSlaTracked = false;
      let isTicketSlaBreached = false;
      if (t.slaResolutionDueAt) {
        isTicketSlaTracked = true;
        slaTrackedCount++;
        const slaDue = new Date(t.slaResolutionDueAt).getTime();
        const resolvedOrNow = isDone ? new Date(t.updatedAt).getTime() : now;
        if (resolvedOrNow > slaDue) {
          isTicketSlaBreached = true;
          breachedSlaCount++;
        }
      }

      statusMap.set(st, (statusMap.get(st) || 0) + 1);
      priorityMap.set(pr, (priorityMap.get(pr) || 0) + 1);

      const assigneeKey = t.assignee?.id || 'UNASSIGNED';
      if (!assigneeMap.has(assigneeKey)) {
        assigneeMap.set(assigneeKey, {
          userId: assigneeKey,
          fullName: t.assignee?.fullName || 'Unassigned',
          email: t.assignee?.email || '',
          total: 0,
          completed: 0,
          inProgress: 0,
          inReview: 0,
          blocked: 0,
          overdue: 0,
          storyPoints: 0,
          slaTracked: 0,
          slaBreached: 0,
          slaComplianceRate: 100,
          tickets: [],
        });
      }
      const aEntry = assigneeMap.get(assigneeKey)!;
      aEntry.total++;
      if (isDone) aEntry.completed++;
      if (st === 'IN_PROGRESS' || st === 'IN_REVIEW') aEntry.inProgress++;
      if (st === 'IN_REVIEW' || st === 'PENDING_APPROVAL') aEntry.inReview++;
      if (st === 'BLOCKED') aEntry.blocked++;
      if (isOverdue) aEntry.overdue++;
      aEntry.storyPoints += t.storyPoints || 0;
      if (isTicketSlaTracked) {
        aEntry.slaTracked++;
        if (isTicketSlaBreached) aEntry.slaBreached++;
      }
      aEntry.tickets.push({
        id: t.id,
        ticketKey: t.ticketKey,
        title: t.title,
        status: t.status,
        priority: t.priority,
        storyPoints: t.storyPoints ?? null,
        dueDate: t.dueDate ? new Date(t.dueDate).toISOString() : null,
        slaResolutionDueAt: t.slaResolutionDueAt ? new Date(t.slaResolutionDueAt).toISOString() : null,
        isOverdue,
        isSlaBreached: isTicketSlaBreached,
        updatedAt: new Date(t.updatedAt).toISOString(),
      });

      if (t.team) {
        if (!teamMap.has(t.team.id)) {
          teamMap.set(t.team.id, {
            teamId: t.team.id,
            name: t.team.name,
            keyPrefix: t.team.keyPrefix,
            total: 0,
            completed: 0,
            inProgress: 0,
          });
        }
        const tmEntry = teamMap.get(t.team.id)!;
        tmEntry.total++;
        if (isDone) tmEntry.completed++;
        if (st === 'IN_PROGRESS' || st === 'IN_REVIEW') tmEntry.inProgress++;
      }
    }

    const completionRate = totalTickets > 0 ? Math.round((completedTickets / totalTickets) * 100) : 0;
    const slaComplianceRate =
      slaTrackedCount > 0
        ? Math.round(((slaTrackedCount - breachedSlaCount) / slaTrackedCount) * 100)
        : 100;

    const workloadByAssignee = Array.from(assigneeMap.values())
      .map((a) => ({
        ...a,
        slaComplianceRate:
          a.slaTracked > 0 ? Math.round(((a.slaTracked - a.slaBreached) / a.slaTracked) * 100) : 100,
      }))
      .sort((a, b) => b.total - a.total);

    return reply.send({
      data: {
        project: { id: targetProject.id, key: targetProject.key, name: targetProject.name },
        summary: {
          totalTickets,
          completedTickets,
          inProgressTickets,
          overdueTickets,
          completionRate,
          slaComplianceRate,
          breachedSlaCount,
        },
        statusBreakdown: Array.from(statusMap.entries()).map(([status, count]) => ({ status, count })),
        priorityBreakdown: Array.from(priorityMap.entries()).map(([priority, count]) => ({ priority, count })),
        workloadByAssignee,
        teamBreakdown: Array.from(teamMap.values()).sort((a, b) => b.total - a.total),
      },
    });
  });

  // 4. Monthly Statistics (Individual Users & Projects + 6-Month Trend)
  fastify.get('/monthly', async (request, reply) => {
    const caller = await getCurrentUser(request);
    if (!caller) {
      return reply.status(401).send({ error: 'Authentication required' });
    }

    const { month: rawMonth, projectKey: rawProjectKey } = request.query as {
      month?: string;
      projectKey?: string;
    };

    const nowDate = new Date();
    const defaultMonth = `${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, '0')}`;
    const monthStr = rawMonth && /^\d{4}-\d{2}$/.test(rawMonth) ? rawMonth : defaultMonth;
    const [yearNum, monthNum] = monthStr.split('-').map(Number);

    const monthStart = new Date(yearNum, monthNum - 1, 1, 0, 0, 0, 0);
    const monthEnd = new Date(yearNum, monthNum, 1, 0, 0, 0, 0);
    const trendStart = new Date(yearNum, monthNum - 6, 1, 0, 0, 0, 0);

    const normalizedProjectKey =
      rawProjectKey && rawProjectKey.trim().toUpperCase() !== 'ALL'
        ? rawProjectKey.trim().toUpperCase()
        : undefined;

    const callerTierInfo = await getUserRoleTier(caller.id, normalizedProjectKey);
    const userTeamIds = await getUserTeamIds(caller.id);

    // Determine which user IDs the caller is allowed to see in individual user stats
    let visibilityScope: 'SELF' | 'TEAM' | 'ALL' = 'SELF';
    const visibleUserIds = new Set<string>([caller.id]);

    if (callerTierInfo.tier >= 3) {
      visibilityScope = 'ALL';
    } else if (callerTierInfo.tier === 2) {
      visibilityScope = 'TEAM';
      if (userTeamIds.length > 0) {
        const [teamRows, memberRows] = await Promise.all([
          db.select({ leadId: teams.leadId }).from(teams).where(inArray(teams.id, userTeamIds)),
          db
            .select({ userId: teamMembers.userId })
            .from(teamMembers)
            .where(inArray(teamMembers.teamId, userTeamIds)),
        ]);
        for (const t of teamRows) {
          if (t.leadId) visibleUserIds.add(t.leadId);
        }
        for (const m of memberRows) {
          visibleUserIds.add(m.userId);
        }
      }
    }

    // Load target project(s)
    const allProjects = normalizedProjectKey
      ? await db.query.projects.findMany({ where: eq(projects.key, normalizedProjectKey) })
      : await db.query.projects.findMany({ orderBy: (p, { asc }) => [asc(p.name)] });

    if (normalizedProjectKey && allProjects.length === 0) {
      return reply.status(404).send({ error: 'Project not found' });
    }

    const projectIds = allProjects.map((p) => p.id);
    if (projectIds.length === 0) {
      return reply.send({
        data: {
          month: monthStr,
          projectKey: normalizedProjectKey || 'ALL',
          visibilityScope,
          summary: {
            tasksCreated: 0,
            tasksCompleted: 0,
            inProgress: 0,
            overdue: 0,
            onTimeCompletionRate: 100,
            storyPointsCompleted: 0,
            commentsCount: 0,
            standupsCount: 0,
            slaComplianceRate: 100,
          },
          projectStats: [],
          userStats: [],
          trend: [],
        },
      });
    }

    const [allTickets, allUsers, recentComments, recentStandups] = await Promise.all([
      db.query.tickets.findMany({
        where: and(inArray(tickets.projectId, projectIds), isNull(tickets.deletedAt)),
        columns: {
          id: true,
          projectId: true,
          teamId: true,
          assigneeId: true,
          reporterId: true,
          status: true,
          storyPoints: true,
          dueDate: true,
          slaResolutionDueAt: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
      db
        .select({
          id: users.id,
          fullName: users.fullName,
          email: users.email,
          designation: users.designation,
          status: users.status,
        })
        .from(users),
      db
        .select({
          id: ticketComments.id,
          authorId: ticketComments.authorId,
          createdAt: ticketComments.createdAt,
          projectId: tickets.projectId,
        })
        .from(ticketComments)
        .innerJoin(tickets, eq(ticketComments.ticketId, tickets.id))
        .where(
          and(
            inArray(tickets.projectId, projectIds),
            gte(ticketComments.createdAt, trendStart),
            lt(ticketComments.createdAt, monthEnd)
          )
        ),
      db
        .select({
          id: dailyStandups.id,
          userId: dailyStandups.userId,
          projectId: dailyStandups.projectId,
          standupDate: dailyStandups.standupDate,
        })
        .from(dailyStandups)
        .where(inArray(dailyStandups.projectId, projectIds)),
    ]);

    // Filter tickets for team isolation when caller is below Tier 3
    const projectById = new Map(allProjects.map((p) => [p.id, p]));
    const visibleTickets =
      callerTierInfo.tier >= 3
        ? allTickets
        : allTickets.filter((t) => {
            const proj = projectById.get(t.projectId);
            if (proj && (proj.projectManagerId === caller.id || proj.reviewerId === caller.id)) {
              return true;
            }
            return !t.teamId || userTeamIds.includes(t.teamId);
          });

    const userById = new Map(allUsers.map((u) => [u.id, u]));
    const doneStatuses = new Set(['DONE', 'RESOLVED', 'CLOSED']);
    const inProgressStatuses = new Set(['IN_PROGRESS', 'IN_REVIEW']);
    const nowMs = Date.now();
    const monthStartMs = monthStart.getTime();
    const monthEndMs = monthEnd.getTime();

    interface StatsAccumulator {
      tasksCreated: number;
      tasksCompleted: number;
      inProgress: number;
      overdue: number;
      onTimeEligible: number;
      onTimeCompleted: number;
      storyPointsCompleted: number;
      commentsCount: number;
      standupsCount: number;
      slaTracked: number;
      slaBreached: number;
    }

    const emptyAcc = (): StatsAccumulator => ({
      tasksCreated: 0,
      tasksCompleted: 0,
      inProgress: 0,
      overdue: 0,
      onTimeEligible: 0,
      onTimeCompleted: 0,
      storyPointsCompleted: 0,
      commentsCount: 0,
      standupsCount: 0,
      slaTracked: 0,
      slaBreached: 0,
    });

    const summaryAcc = emptyAcc();
    const projectAccMap = new Map<string, StatsAccumulator>();
    const userAccMap = new Map<string, StatsAccumulator>();

    for (const p of allProjects) {
      projectAccMap.set(p.id, emptyAcc());
    }

    const ensureUserAcc = (uid: string) => {
      let acc = userAccMap.get(uid);
      if (!acc) {
        acc = emptyAcc();
        userAccMap.set(uid, acc);
      }
      return acc;
    };

    // Always ensure the caller has an entry
    ensureUserAcc(caller.id);

    for (const t of visibleTickets) {
      const pAcc = projectAccMap.get(t.projectId);
      const st = t.status.toUpperCase();
      const isDone = doneStatuses.has(st);
      const createdMs = new Date(t.createdAt).getTime();
      const updatedMs = new Date(t.updatedAt).getTime();
      const dueMs = t.dueDate ? new Date(t.dueDate).getTime() : null;
      const createdInMonth = createdMs >= monthStartMs && createdMs < monthEndMs;
      const completedInMonth = isDone && updatedMs >= monthStartMs && updatedMs < monthEndMs;
      const isOverdue =
        !isDone && dueMs !== null && dueMs < nowMs && dueMs >= monthStartMs && dueMs < monthEndMs;
      const isActiveInProgress = inProgressStatuses.has(st) && (createdMs < monthEndMs);

      const applyTicketToAcc = (acc: StatsAccumulator, role: 'PROJECT' | 'CREATOR' | 'ASSIGNEE') => {
        if (createdInMonth && role !== 'ASSIGNEE') {
          acc.tasksCreated++;
        }
        if (completedInMonth && role !== 'CREATOR') {
          acc.tasksCompleted++;
          acc.storyPointsCompleted += t.storyPoints || 0;
          if (dueMs !== null) {
            acc.onTimeEligible++;
            if (updatedMs <= dueMs) {
              acc.onTimeCompleted++;
            }
          }
        }
        if (isActiveInProgress && role !== 'CREATOR') {
          acc.inProgress++;
        }
        if (isOverdue && role !== 'CREATOR') {
          acc.overdue++;
        }
        if ((createdInMonth || completedInMonth) && t.slaResolutionDueAt && role !== 'CREATOR') {
          acc.slaTracked++;
          const slaDueMs = new Date(t.slaResolutionDueAt).getTime();
          const checkMs = isDone ? updatedMs : nowMs;
          if (checkMs > slaDueMs) {
            acc.slaBreached++;
          }
        }
      };

      applyTicketToAcc(summaryAcc, 'PROJECT');
      if (pAcc) applyTicketToAcc(pAcc, 'PROJECT');

      if (t.reporterId) {
        applyTicketToAcc(ensureUserAcc(t.reporterId), 'CREATOR');
      }
      if (t.assigneeId) {
        applyTicketToAcc(ensureUserAcc(t.assigneeId), 'ASSIGNEE');
      }
    }

    // Comments in selected month
    for (const c of recentComments) {
      const cMs = new Date(c.createdAt).getTime();
      if (cMs >= monthStartMs && cMs < monthEndMs) {
        summaryAcc.commentsCount++;
        const pAcc = projectAccMap.get(c.projectId);
        if (pAcc) pAcc.commentsCount++;
        ensureUserAcc(c.authorId).commentsCount++;
      }
    }

    // Standups in selected month (standupDate starts with 'YYYY-MM')
    for (const s of recentStandups) {
      if (s.standupDate.startsWith(monthStr)) {
        summaryAcc.standupsCount++;
        const pAcc = projectAccMap.get(s.projectId);
        if (pAcc) pAcc.standupsCount++;
        ensureUserAcc(s.userId).standupsCount++;
      }
    }

    const finalizeRates = (acc: StatsAccumulator) => ({
      tasksCreated: acc.tasksCreated,
      tasksCompleted: acc.tasksCompleted,
      inProgress: acc.inProgress,
      overdue: acc.overdue,
      onTimeCompletionRate:
        acc.onTimeEligible > 0 ? Math.round((acc.onTimeCompleted / acc.onTimeEligible) * 100) : 100,
      storyPointsCompleted: acc.storyPointsCompleted,
      commentsCount: acc.commentsCount,
      standupsCount: acc.standupsCount,
      slaComplianceRate:
        acc.slaTracked > 0 ? Math.round(((acc.slaTracked - acc.slaBreached) / acc.slaTracked) * 100) : 100,
    });

    const projectStats = allProjects
      .map((p) => ({
        projectId: p.id,
        projectKey: p.key,
        projectName: p.name,
        ...finalizeRates(projectAccMap.get(p.id) || emptyAcc()),
      }))
      .sort((a, b) => b.tasksCompleted - a.tasksCompleted || b.tasksCreated - a.tasksCreated);

    const userStats = Array.from(userAccMap.entries())
      .filter(([uid]) => visibilityScope === 'ALL' || visibleUserIds.has(uid))
      .map(([uid, acc]) => {
        const u = userById.get(uid);
        return {
          userId: uid,
          fullName: u?.fullName || 'Unknown User',
          email: u?.email || '',
          designation: u?.designation || null,
          ...finalizeRates(acc),
        };
      })
      .sort((a, b) => b.tasksCompleted - a.tasksCompleted || b.commentsCount - a.commentsCount);

    // Build 6-month trend ending at selected month
    const trend: Array<{
      month: string;
      label: string;
      tasksCreated: number;
      tasksCompleted: number;
      storyPointsCompleted: number;
      activityCount: number;
    }> = [];

    for (let i = 5; i >= 0; i--) {
      const mStart = new Date(yearNum, monthNum - 1 - i, 1, 0, 0, 0, 0);
      const mEnd = new Date(yearNum, monthNum - i, 1, 0, 0, 0, 0);
      const mStr = `${mStart.getFullYear()}-${String(mStart.getMonth() + 1).padStart(2, '0')}`;
      const mLabel = mStart.toLocaleDateString([], { month: 'short', year: '2-digit' });
      const mStartMs = mStart.getTime();
      const mEndMs = mEnd.getTime();

      let created = 0;
      let completed = 0;
      let points = 0;
      let activity = 0;

      for (const t of visibleTickets) {
        const cMs = new Date(t.createdAt).getTime();
        const uMs = new Date(t.updatedAt).getTime();
        if (cMs >= mStartMs && cMs < mEndMs) created++;
        if (doneStatuses.has(t.status.toUpperCase()) && uMs >= mStartMs && uMs < mEndMs) {
          completed++;
          points += t.storyPoints || 0;
        }
      }

      for (const c of recentComments) {
        const cMs = new Date(c.createdAt).getTime();
        if (cMs >= mStartMs && cMs < mEndMs) activity++;
      }
      for (const s of recentStandups) {
        if (s.standupDate.startsWith(mStr)) activity++;
      }

      trend.push({
        month: mStr,
        label: mLabel,
        tasksCreated: created,
        tasksCompleted: completed,
        storyPointsCompleted: points,
        activityCount: activity,
      });
    }

    return reply.send({
      data: {
        month: monthStr,
        projectKey: normalizedProjectKey || 'ALL',
        visibilityScope,
        summary: finalizeRates(summaryAcc),
        projectStats,
        userStats,
        trend,
      },
    });
  });
};
