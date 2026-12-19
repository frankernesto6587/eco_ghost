import { useId, useRef, useState, type ComponentRef } from 'react';
import { App, Button, Empty, Input, Segmented, Spin } from 'antd';
import { Copy } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, assertRecipient } from '@/services/api';
import { assistantMetric, proposalTexts, type CodexDrafts } from '@/lib/assistantSettings';
import css from './AssistantSettings.module.css';

type Proposal = CodexDrafts & {
  id: string; title: string; task: string; status: 'OPEN' | 'ACCEPTED' | 'REJECTED';
  count: number; effort: string; risk: string;
};
type Report = {
  proposals: Proposal[];
  metrics: { kind: string; event: string; _count: number; version: string; _avg: { durationMs: number } }[];
};
const names = { OPEN: 'Por revisar', ACCEPTED: 'Aceptadas', REJECTED: 'Descartadas' };

function DraftText({ label, value }: { label: string; value: string }) {
  const id = useId();
  const input = useRef<ComponentRef<typeof Input.TextArea>>(null);
  const { message } = App.useApp();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      message.success('Texto copiado');
    } catch {
      input.current?.focus({ cursor: 'all' });
      message.info('Copia manualmente el texto seleccionado.');
    }
  };
  return (
    <div className={css.draft}>
      <div className={css.draftHeader}>
        <label htmlFor={id}>{label}</label>
        <Button type="text" icon={<Copy size={16} />} aria-label={`Copiar ${label}`} onClick={copy} />
      </div>
      <Input.TextArea ref={input} id={id} aria-label={label} autoSize={{ minRows: 3, maxRows: 7 }}
        readOnly spellCheck={false} value={value} />
    </div>
  );
}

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
      <p className={css.help}>
        Estas propuestas se basan en datos agregados de la organización. Aceptar una idea la deja para revisión técnica.
        Eco no instala herramientas ni aplica cambios automáticamente.
      </p>
      {report.isLoading && <Spin size="small" />}
      {report.isError && <Button onClick={() => report.refetch()}>Volver a cargar</Button>}
      {current && <>
        <Segmented<Proposal['status']> block size="small" value={status} onChange={setStatus}
          options={Object.entries(names).map(([value, label]) => ({ label, value: value as Proposal['status'] }))} />
        {!proposals?.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="Sin propuestas en esta vista" />}
        {proposals?.map((p) => <article key={p.id} className={css.proposal}>
          <h4>{p.title} · {p.count} {p.count === 1 ? 'caso' : 'casos'}</h4>
          <p>{p.task}</p>
          <p className={css.help}>Esfuerzo {p.effort.toLowerCase()} · Riesgo {p.risk}</p>
          <details><summary>Preparar para Codex</summary>
            <p className={css.help}>
              Revisa los borradores antes de copiarlos. La skill orienta a Codex durante el desarrollo.
            </p>
            {proposalTexts(p).map((part) => <DraftText key={part.label} {...part} />)}
          </details>
          <div className={css.row}>
            {status === 'OPEN' ? <>
              <Button disabled={review.isPending || report.isFetching} onClick={() => review.mutate({ id: p.id, status: 'REJECTED' })}>Descartar</Button>
              <Button disabled={review.isPending || report.isFetching} onClick={() => review.mutate({ id: p.id, status: 'ACCEPTED' })}>Aceptar idea</Button>
            </> : <Button disabled={review.isPending || report.isFetching} onClick={() => review.mutate({ id: p.id, status: 'OPEN' })}>Reabrir</Button>}
          </div>
        </article>)}
        <details><summary>Métricas por versión</summary>
          {!current.metrics.length && <p className={css.help}>Aún no hay actividad registrada.</p>}
          {current.metrics.map((m) => {
            const labels = assistantMetric(m.kind, m.event);
            return <div key={[m.kind, m.event, m.version].join(':')} className={css.row}>
              <div><strong>{labels.event}</strong><div>{labels.kind} · {m.version}</div></div>
              <span>{m._count} {m._count === 1 ? 'caso' : 'casos'} · {Math.round(m._avg.durationMs)} ms</span>
            </div>;
          })}
        </details>
      </>}
    </details>
  );
}
