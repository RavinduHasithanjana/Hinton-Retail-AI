import { Construction } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui';

/**
 * Honest placeholder for modules that ship in later phases (spec §33:
 * never present placeholder functionality as complete, never fake data).
 */
export function NotImplementedPage({
  title,
  arrives,
}: {
  title: string;
  arrives: string;
}): React.JSX.Element {
  return (
    <div className="mx-auto max-w-2xl">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Construction className="h-4 w-4 text-muted" aria-hidden />
            {title}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm text-muted">
          <p>
            This module is planned for <strong>{arrives}</strong> of the implementation
            roadmap (see <code>docs/backlog.md</code>).
          </p>
          <p>
            No demo or mock data is shown here — the page becomes live when the real,
            permission-checked data behind it exists.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
