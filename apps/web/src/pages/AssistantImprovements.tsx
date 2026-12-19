import { useState } from 'react';
import { App, Button, Empty, Input, Segmented, Spin } from 'antd';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, assertRecipient } from '@/services/api';
import css from './AssistantSettings.module.css';

type Proposal = {
  id: string; title: string; task: string; status: 'OPEN' | 'ACCEPTED' | 'REJECTED';
  count: number; effort: string; risk: string; prompt: string; skillDraft: string;
};
type Report = {
  proposals: Proposal[];
  metrics: { kind: string; event: string; _count: number; version: string; _avg: { durationMs: number } }[];
};
const names = { OPEN: 'Por revisar', ACCEPTED: 'Aceptadas', REJECTED: 'Descartadas' };

export function AssistantImprovements({ orgId, userId }: { orgId: string; userId: string }) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<Proposal['status']>('OPEN');
  const { message } = App.useApp();
  const cache = useQueryClient();
  const queryKey = ['assistant-improvements', orgId, userId];
  const report = useQuery({
    queryKey, enabled: open, gcTime: 0, retry: false, staleTime: 0, refetchOnWindowFocus: 'always',
    queryFn: async ({ signal }) => {
      assertRecipient(orgId, userId);
      return (await api.get<Report>('/assistant/improvements', { signal })).data;
    },
  });
  const review = useMutation({
    mutationFn: ({ id, status }: Pick<Proposal, 'id' | 'status'>) => {
      assertRecipient(orgId, userId);
      return api.patch('/assistant/improvements/' + encodeURIComponent(id), { status });
    },
    onSuccess: () => cache.invalidateQueries({ queryKey }),
    onError: () => {
      message.error('No se pudo actualizar la propuesta.');
      void cache.invalidateQueries({ queryKey });
    },
  });
  const current = report.isSuccess && report.isFetchedAfterMount ? report.data : undefined;
  const proposals = current?.proposals.filter((p) => p.status === status);
  return (
    <details className={css.fold} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Calidad y mejoras</summary>
      <p className={css.help}>Evidencia agregada de la organización. Aceptar una idea la deja para revisión técnica. Ninguna acción aquí publica código.</p>
      {report.isLoading && <Spin size="small" />}
      {report.isError && <Button onClick={() => report.refetch()}>Volver a cargar</Button>}
      {current && <>
        <Segmented<Proposal['status']> block size="small" value={status} onChange={setStatus}
          options={Object.entries(names).map(([value, label]) => ({ label, value: value as Proposal['status'] }))} />
        {!proposals?.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="Sin propuestas en esta vista" />}
        {proposals?.map((p) => <article key={p.id}>
          <h4>{p.title} · {p.count} casos</h4>
          <p>{p.task}</p>
          <p className={css.help}>Esfuerzo {p.effort.toLowerCase()} · Riesgo · {p.risk}</p>
          <details><summary>Preparar para Codex</summary>
            <Input.TextArea aria-label="Instrucciones para Codex" autoSize readOnly value={p.prompt} />
            <Input.TextArea aria-label="Borrador de skill" autoSize readOnly value={p.skillDraft} />
          </details>
          <div className={css.row}>
            {status === 'OPEN' ? <>
              <Button disabled={review.isPending} onClick={() => review.mutate({ id: p.id, status: 'REJECTED' })}>Descartar</Button>
              <Button disabled={review.isPending} onClick={() => review.mutate({ id: p.id, status: 'ACCEPTED' })}>Aceptar idea</Button>
            </> : <Button disabled={review.isPending} onClick={() => review.mutate({ id: p.id, status: 'OPEN' })}>Reabrir</Button>}
          </div>
        </article>)}
        <details><summary>Métricas por versión</summary>
          {current.metrics.map((m) => <p key={[m.kind,m.event,m.version].join(':')} className={css.help}>
            {m.version} · {m.kind} · {m.event} · {m._count} casos · {Math.round(m._avg.durationMs)} ms
          </p>)}
        </details>
      </>}
    </details>
  );
}
