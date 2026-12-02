'use client';

import React, { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { fetchTickets, createTicket, fetchProjectAssignableUsers, Ticket, UserPersona } from '../lib/api';
import { exportTasksToXlsx } from '../lib/exportTasksXlsx';
import { KanbanBoard } from '../components/kanban/KanbanBoard';
import { CreateTicketModal } from '../components/kanban/CreateTicketModal';
import { TicketDetailModal } from '../components/kanban/TicketDetailModal';
import { ImportTasksXlsxModal } from '../components/kanban/ImportTasksXlsxModal';
import { useProject } from '../context/ProjectContext';
import { usePermissions } from '../hooks/usePermissions';
import { Plus, Search, Filter, FolderGit2, FileSpreadsheet, User, ArrowUpDown, Download, ChevronDown } from 'lucide-react';
import Link from 'next/link';

export default function Home() {
  const queryClient = useQueryClient();
  const { activeProject, projects, isLoadingProjects } = useProject();
  const [selectedTicket, setSelectedTicket] = useState<Ticket | null>(null);
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [isImportModalOpen, setIsImportModalOpen] = useState(false);
  const [isExportMenuOpen, setIsExportMenuOpen] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const { roleTier, user } = usePermissions();
  const canImport = roleTier >= 3;

  // Functional Filters & Sorting
  const [searchQuery, setSearchQuery] = useState('');
  const [priorityFilter, setPriorityFilter] = useState<'ALL' | 'URGENT' | 'HIGH' | 'MEDIUM' | 'LOW'>('ALL');
  const [userFilter, setUserFilter] = useState<string>('ALL');
  const [sortBy, setSortBy] = useState<string>('DEFAULT');

  // Fetch project tickets
  const { data: tickets = [] } = useQuery({
    queryKey: ['tickets', activeProject?.key || 'CORE'],
    queryFn: () => fetchTickets(activeProject?.key || 'CORE'),
    enabled: !!activeProject,
  });

  // Fetch assignable project users
  const { data: projectUsers = [] } = useQuery({
    queryKey: ['projectAssignableUsers', activeProject?.id],
    queryFn: () => (activeProject ? fetchProjectAssignableUsers(activeProject.id) : Promise.resolve([])),
    enabled: !!activeProject?.id,
  });

  const availableAssignees = React.useMemo(() => {
    const map = new Map<string, { id: string; fullName: string }>();
    projectUsers.forEach((u) => map.set(u.id, { id: u.id, fullName: u.fullName }));
    tickets.forEach((t) => {
      if (t.assignee) map.set(t.assignee.id, { id: t.assignee.id, fullName: t.assignee.fullName });
    });
    return Array.from(map.values()).sort((a, b) => a.fullName.localeCompare(b.fullName));
  }, [projectUsers, tickets]);

  // Compute filtered tickets for board display & export
  const q = searchQuery.toLowerCase().trim();
  const filteredTickets = React.useMemo(() => {
    return tickets.filter((t) => {
      const matchesSearch =
        !q ||
        t.title.toLowerCase().includes(q) ||
        t.ticketKey.toLowerCase().includes(q) ||
        (t.displayKey && t.displayKey.toLowerCase().includes(q)) ||
        (t.description && t.description.replace(/<[^>]*>/g, ' ').toLowerCase().includes(q)) ||
        (t.assignee?.fullName && t.assignee.fullName.toLowerCase().includes(q)) ||
        (t.assignee?.email && t.assignee.email.toLowerCase().includes(q));

      const matchesPriority =
        !priorityFilter || priorityFilter === 'ALL' || t.priority === priorityFilter;

      const matchesUser =
        !userFilter || userFilter === 'ALL'
          ? true
          : userFilter === 'UNASSIGNED'
          ? !t.assigneeId
          : t.assigneeId === userFilter;

      return matchesSearch && matchesPriority && matchesUser;
    });
  }, [tickets, q, priorityFilter, userFilter]);

  const assignedTicketsCount = React.useMemo(() => {
    return tickets.filter((t) => Boolean(t.assigneeId || t.assignee?.email)).length;
  }, [tickets]);

  const handleExport = async (mode: 'CURRENT' | 'ASSIGNED_ONLY' | 'ALL') => {
    setIsExporting(true);
    setIsExportMenuOpen(false);
    try {
      const projectKey = activeProject?.key || 'CORE';
      let exportList = filteredTickets;
      let suffix = 'board-tasks';

      if (mode === 'ASSIGNED_ONLY') {
        exportList = tickets.filter((t) => Boolean(t.assigneeId || t.assignee?.email));
        suffix = 'assigned-tasks';
      } else if (mode === 'ALL') {
        exportList = tickets;
        suffix = 'all-tasks';
      } else {
        if (userFilter !== 'ALL' && userFilter !== 'UNASSIGNED') {
          const userObj = availableAssignees.find((u) => u.id === userFilter);
          suffix = `tasks-${userObj?.fullName?.replace(/\s+/g, '_') || 'assigned'}`;
        }
      }

      await exportTasksToXlsx(exportList, {
        filename: `${projectKey}-${suffix}-${new Date().toISOString().split('T')[0]}`,
      });
    } catch (err) {
      console.error('Failed to export tasks to xlsx', err);
      alert('Failed to export tasks to Excel.');
    } finally {
      setIsExporting(false);
    }
  };

  // Create ticket mutation
  const createTicketMutation = useMutation({
    mutationFn: createTicket,
    onSuccess: () => {
      if (activeProject) {
        queryClient.invalidateQueries({ queryKey: ['tickets', activeProject.key] });
      }
      setIsCreateModalOpen(false);
    },
  });

  const priorities: ('ALL' | 'URGENT' | 'HIGH' | 'MEDIUM' | 'LOW')[] = [
    'ALL',
    'URGENT',
    'HIGH',
    'MEDIUM',
    'LOW',
  ];

  if (!isLoadingProjects && projects.length === 0) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-8 text-center min-h-[500px]">
        <div className="w-16 h-16 rounded-3xl bg-blue-50 dark:bg-blue-950/60 border border-blue-200 dark:border-blue-900/50 flex items-center justify-center text-blue-600 mb-4 shadow-xs">
          <FolderGit2 className="w-8 h-8" />
        </div>
        <h3 className="text-base font-bold text-slate-900 dark:text-slate-100 mb-1">No Projects Found</h3>
        <p className="text-xs text-slate-500 dark:text-slate-400 max-w-sm mb-6">
          Your workspace is completely clean. Create your first project to start organizing tasks, sprints, and team deliverables.
        </p>
        <Link
          href="/projects"
          className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-semibold text-xs shadow-sm transition active:scale-95"
        >
          <Plus className="w-4 h-4" />
          Create First Project
        </Link>
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col min-w-0">
      {/* Standard Page Header */}
      <div className="mb-6 flex flex-col gap-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h1 className="text-xl md:text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
              {activeProject?.name || 'Engineering'} Board
            </h1>
            <p className="text-xs md:text-sm text-slate-500 dark:text-slate-400 mt-1">
              Sprint tasks and workflow state tracking.
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {/* Export XLSX Button with Dropdown */}
            <div className="relative">
              <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 shadow-2xs overflow-hidden">
                <button
                  type="button"
                  onClick={() => handleExport('CURRENT')}
                  disabled={isExporting || tickets.length === 0}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 text-xs font-semibold transition active:scale-[0.98] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                  title="Export tasks as an XLSX file matching the bulk upload format"
                >
                  <Download className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                  <span>{isExporting ? 'Exporting...' : 'Export XLSX'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setIsExportMenuOpen((prev) => !prev)}
                  disabled={isExporting || tickets.length === 0}
                  className="px-1.5 py-1.5 border-l border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-500 dark:text-slate-400 transition cursor-pointer disabled:opacity-50"
                  title="Export options"
                >
                  <ChevronDown className="h-3.5 w-3.5" />
                </button>
              </div>

              {isExportMenuOpen && (
                <>
                  <div
                    className="fixed inset-0 z-20"
                    onClick={() => setIsExportMenuOpen(false)}
                  />
                  <div className="absolute right-0 mt-1.5 w-60 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-lg p-1.5 z-30 text-xs animate-in fade-in zoom-in-95">
                    <div className="px-2 py-1.5 text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
                      Export XLSX Format
                    </div>
                    <button
                      type="button"
                      onClick={() => handleExport('CURRENT')}
                      className="w-full flex items-center justify-between px-2.5 py-2 rounded-lg text-left text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer"
                    >
                      <div className="flex flex-col">
                        <span className="font-medium">Current View</span>
                        <span className="text-[11px] text-slate-400">Export filtered board tasks</span>
                      </div>
                      <span className="text-[11px] font-mono text-slate-400 font-semibold">{filteredTickets.length}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleExport('ASSIGNED_ONLY')}
                      className="w-full flex items-center justify-between px-2.5 py-2 rounded-lg text-left text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer"
                    >
                      <div className="flex flex-col">
                        <span className="font-medium">Assigned Tasks Only</span>
                        <span className="text-[11px] text-slate-400">Tasks with assigned members</span>
                      </div>
                      <span className="text-[11px] font-mono text-slate-400 font-semibold">{assignedTicketsCount}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleExport('ALL')}
                      className="w-full flex items-center justify-between px-2.5 py-2 rounded-lg text-left text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer"
                    >
                      <div className="flex flex-col">
                        <span className="font-medium">All Project Tasks</span>
                        <span className="text-[11px] text-slate-400">Entire project task list</span>
                      </div>
                      <span className="text-[11px] font-mono text-slate-400 font-semibold">{tickets.length}</span>
                    </button>
                  </div>
                </>
              )}
            </div>

            {canImport && (
              <button
                onClick={() => setIsImportModalOpen(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:border-slate-300 dark:hover:border-slate-600 text-slate-700 dark:text-slate-300 text-xs font-semibold shadow-2xs transition active:scale-[0.98] cursor-pointer"
              >
                <FileSpreadsheet className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                <span>Import XLSX</span>
              </button>
            )}
            <button
              onClick={() => setIsCreateModalOpen(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold shadow-2xs transition active:scale-[0.98] cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>New Task</span>
            </button>
          </div>
        </div>

        {/* Search & Filter Bar */}
        <div className="pt-2">
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-2xs">
            {/* Functional Search Input */}
            <div className="relative flex-1 max-w-sm">
              <Search className="absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-400" />
              <input
                type="text"
                placeholder="Search by key, title, or assignee..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full pl-8 pr-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:border-blue-600 focus:bg-white dark:focus:bg-slate-900 transition"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2.5 overflow-x-auto pb-1 sm:pb-0">
              {/* All Tasks / My Tasks Toggle */}
              {user?.id && (
                <div className="inline-flex items-center p-0.5 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200/80 dark:border-slate-700/80">
                  <button
                    type="button"
                    onClick={() => setUserFilter('ALL')}
                    className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition cursor-pointer ${
                      userFilter === 'ALL'
                        ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-2xs'
                        : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                    }`}
                  >
                    All Tasks
                  </button>
                  <button
                    type="button"
                    onClick={() => setUserFilter(user.id)}
                    className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition cursor-pointer ${
                      userFilter === user.id
                        ? 'bg-blue-600 text-white shadow-2xs'
                        : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                    }`}
                  >
                    My Tasks
                  </button>
                </div>
              )}

              {/* User / Assignee Filter */}
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] font-medium text-slate-400 flex items-center gap-1">
                  <User className="h-3 w-3" /> Assignee:
                </span>
                <select
                  value={userFilter}
                  onChange={(e) => setUserFilter(e.target.value)}
                  className="px-2 py-1 rounded-md text-[11px] font-medium border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-300 focus:outline-none focus:border-blue-600 cursor-pointer"
                >
                  <option value="ALL">All Assignees</option>
                  <option value="UNASSIGNED">Unassigned</option>
                  {availableAssignees.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.fullName}
                    </option>
                  ))}
                </select>
              </div>

              {/* Sort Selector */}
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] font-medium text-slate-400 flex items-center gap-1">
                  <ArrowUpDown className="h-3 w-3" /> Sort:
                </span>
                <select
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value)}
                  className="px-2 py-1 rounded-md text-[11px] font-medium border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-300 focus:outline-none focus:border-blue-600 cursor-pointer"
                >
                  <option value="DEFAULT">Default</option>
                  <option value="ASSIGNEE_ASC">Assignee (A → Z)</option>
                  <option value="ASSIGNEE_DESC">Assignee (Z → A)</option>
                  <option value="PRIORITY">Priority</option>
                  <option value="DUE_DATE">Due Date</option>
                </select>
              </div>

              {/* Functional Priority Pill Selectors */}
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] font-medium text-slate-400 flex items-center gap-1 mr-1">
                  <Filter className="h-3 w-3" /> Priority:
                </span>
                {priorities.map((p) => (
                  <button
                    key={p}
                    onClick={() => setPriorityFilter(p)}
                    className={`px-2 py-0.5 rounded text-[11px] font-medium transition ${
                      priorityFilter === p
                        ? 'bg-blue-600 text-white shadow-2xs font-semibold'
                        : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-200 dark:hover:bg-slate-700'
                    }`}
                  >
                    {p}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Main Kanban Content */}
      {activeProject ? (
        <KanbanBoard
          project={activeProject}
          searchQuery={searchQuery}
          priorityFilter={priorityFilter}
          userFilter={userFilter}
          sortBy={sortBy}
        />
      ) : (
        <div className="flex-1 flex flex-col items-center justify-center text-center p-12">
          <p className="text-xs text-slate-400 dark:text-slate-500">Loading project board...</p>
        </div>
      )}

      {/* Create Task Modal */}
      {isCreateModalOpen && activeProject && (
        <CreateTicketModal
          projectId={activeProject.id}
          isOpen={isCreateModalOpen}
          onClose={() => setIsCreateModalOpen(false)}
          onSubmit={async (data) => {
            await createTicketMutation.mutateAsync(data);
          }}
        />
      )}

      {/* Import XLSX Modal */}
      {canImport && (
        <ImportTasksXlsxModal
          isOpen={isImportModalOpen}
          onClose={() => setIsImportModalOpen(false)}
        />
      )}

      {/* Ticket Detail Modal */}
      <TicketDetailModal
        ticket={selectedTicket}
        onClose={() => setSelectedTicket(null)}
      />
    </div>
  );
}
