import { Ticket } from './api';

export interface ExportTasksOptions {
  filename?: string;
  onlyAssigned?: boolean;
}

/**
 * Extracts tasks into an Excel (.xlsx) file in the exact same format
 * expected by the bulk task import feature (ImportTasksXlsxModal).
 */
export async function exportTasksToXlsx(
  tasks: Ticket[],
  options?: ExportTasksOptions
): Promise<void> {
  const XLSX = await import('xlsx');

  // Exact headers matching ImportTasksXlsxModal & batch import API
  const headers = [
    'Title',
    'Description',
    'Type',
    'Priority',
    'Status',
    'Story Points',
    'Due Date',
    'Deadline',
    'Assignee Email',
  ];

  const targetTasks = options?.onlyAssigned
    ? tasks.filter((t) => Boolean(t.assigneeId || t.assignee?.email))
    : tasks;

  const rows = targetTasks.map((t) => {
    let formattedDate = '';
    if (t.dueDate) {
      try {
        const d = new Date(t.dueDate);
        if (!isNaN(d.getTime())) {
          formattedDate = d.toISOString().split('T')[0];
        }
      } catch {
        formattedDate = '';
      }
    }

    return [
      t.title || '',
      t.description || '',
      t.ticketType || 'TASK',
      t.priority || 'MEDIUM',
      t.status || 'TODO',
      t.storyPoints !== null && t.storyPoints !== undefined ? t.storyPoints : '',
      formattedDate,
      formattedDate,
      t.assignee?.email || '',
    ];
  });

  const ws = XLSX.utils.aoa_to_sheet([headers, ...rows]);

  // Set user-friendly column widths
  ws['!cols'] = [
    { wch: 32 }, // Title
    { wch: 45 }, // Description
    { wch: 15 }, // Type
    { wch: 15 }, // Priority
    { wch: 15 }, // Status
    { wch: 15 }, // Story Points
    { wch: 16 }, // Due Date
    { wch: 16 }, // Deadline
    { wch: 30 }, // Assignee Email
  ];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Tasks');

  const filename = options?.filename ? `${options.filename}.xlsx` : 'tasks-export.xlsx';
  XLSX.writeFile(wb, filename);
}
