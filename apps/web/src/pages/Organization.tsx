import { useState, useCallback } from 'react';
import { isAxiosError, isCancel } from 'axios';
import {
  Button,
  Modal,
  Form,
  Input,
  Select,
  Popconfirm,
  Spin,
  Avatar,
  Checkbox,
  Switch,
} from 'antd';
import {
  CopyOutlined,
  ReloadOutlined,
  DeleteOutlined,
  UserOutlined,
  InfoCircleOutlined,
  LinkOutlined,
  DisconnectOutlined,
} from '@ant-design/icons';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { App } from 'antd';
import { Role, CURRENCIES } from '@ecoghost/shared';
import { organizationsService } from '@/services/organizations.service';
import type { CreateOrganizationDto } from '@/services/organizations.service';
import { usePermissions } from '@/hooks/usePermissions';
import { useAuthStore } from '@/store/auth.store';
import { formatDate } from '@/lib/formatters';
import { calculate, formatScaled, type NumberDraft } from '@/lib/calculation';
import { CalculationInput } from '@/components/common/CalculationInput';
import { valuationService } from '@/services/valuation.service';
import { useValuationStatus } from '@/hooks/useValuation';
import css from './Organization.module.css';

// ---------- Types ----------

interface MemberUser {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
}

interface Member {
  id: string;
  userId: string;
  orgId: string;
  role: Role;
  createdAt: string;
  user: MemberUser;
  /** Solo contadores: lo suyo entra aprobado, hasta los topes por moneda (centavos) */
  autoApprove?: boolean;
  autoApproveLimits?: Record<string, number> | null;
}

const capLimits = { max: Number.MAX_SAFE_INTEGER / 100 };

/** Solo un campo vacío elimina el tope. Un cálculo inválido nunca activa la aprobación sin límite. */
function approvalCaps(drafts: Record<string, NumberDraft>) {
  const caps: Record<string, number> = {};
  for (const [code, value] of Object.entries(drafts)) {
    const result = calculate(value, capLimits);
    if (result.status === 'empty') continue;
    if (result.status !== 'valid') return null;
    caps[code] = result.scaled;
  }
  return caps;
}

/** "Sí, hasta 50 USD · 20 000 MN" / "Sí, sin tope" / "No". */
function approvalSummary(m: Member) {
  if (!m.autoApprove) return 'Autoconfirmar: no';
  const limits = Object.entries(m.autoApproveLimits ?? {});
  if (!limits.length) return 'Autoconfirmar: sí, sin tope';
  const fmt = (c: number) => new Intl.NumberFormat('es-ES', { maximumFractionDigits: 2 }).format(c / 100);
  return `Autoconfirmar hasta ${limits.map(([cur, c]) => `${fmt(c)} ${cur}`).join(' · ')}`;
}

interface OrgDetails {
  id: string;
  name: string;
  slug: string;
  plan: string;
  baseCurrency: string;
  inviteToken?: string;
  telegramConnected?: boolean;
}

// ---------- Role display helpers ----------

const ROLE_CLASS: Record<string, string> = {
  [Role.OWNER]: css.roleOwner,
  [Role.ADMIN]: css.roleAdmin,
  [Role.ACCOUNTANT]: css.roleAccountant,
  [Role.VIEWER]: css.roleViewer,
};

const ROLE_OPTIONS = [
  { label: 'Viewer', value: Role.VIEWER, translationKey: 'organization.roleViewer' },
  { label: 'Accountant', value: Role.ACCOUNTANT, translationKey: 'organization.roleAccountant' },
  { label: 'Admin', value: Role.ADMIN, translationKey: 'organization.roleAdmin' },
];

const getRoleLabel = (role: string, t: (key: string) => string): string => {
  const map: Record<string, string> = {
    [Role.OWNER]: t('organization.roleOwner'),
    [Role.ADMIN]: t('organization.roleAdmin'),
    [Role.ACCOUNTANT]: t('organization.roleAccountant'),
    [Role.VIEWER]: t('organization.roleViewer'),
  };
  return map[role] ?? role;
};

function getInitials(name: string): string {
  return name
    .split(' ')
    .slice(0, 2)
    .map((w) => w[0])
    .join('')
    .toUpperCase();
}

// ---------- Component ----------

export default function OrganizationPage() {
  const { t } = useTranslation();
  const { message } = App.useApp();
  const queryClient = useQueryClient();
  const currentOrg = useAuthStore((state) => state.currentOrg);
  const { canManageMembers, canManageOrg } = usePermissions();

  const [settingsForm] = Form.useForm<CreateOrganizationDto>();
  const [regenerateModalOpen, setRegenerateModalOpen] = useState(false);
  const [selectedExpelIds, setSelectedExpelIds] = useState<string[]>([]);
  const [activeTab, setActiveTab] = useState<'members' | 'settings'>('members');
  const [showInviteHelp, setShowInviteHelp] = useState(false);
  // Autoconfirmar: miembro en edicion, interruptor y topes (en unidades, no centavos)
  const [approvalMember, setApprovalMember] = useState<Member | null>(null);
  const [approvalOn, setApprovalOn] = useState(false);
  const [approvalLimits, setApprovalLimits] = useState<Record<string, NumberDraft>>({});
  const caps = approvalCaps(approvalLimits);

  const orgId = currentOrg?.id ?? '';

  // ---------- Queries ----------

  const { data: members = [], isLoading: membersLoading } = useQuery<Member[]>({
    queryKey: ['members', orgId],
    queryFn: () => organizationsService.getMembers(orgId),
    enabled: !!orgId,
  });

  const { data: orgDetails } = useQuery<OrgDetails>({
    queryKey: ['org-details', orgId],
    queryFn: () => organizationsService.getOne(orgId),
    enabled: !!orgId,
  });

  // ---------- Mutations ----------

  const updateRoleMutation = useMutation({
    mutationFn: ({ memberId, role }: { memberId: string; role: string }) =>
      organizationsService.updateMemberRole(orgId, memberId, { role }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['members', orgId] });
      message.success(t('organization.changeRoleSuccess'));
    },
    onError: () => {
      message.error(t('common.error'));
    },
  });

  // Estadisticas en la moneda de estadisticas (FIFO)
  const valuation = useValuationStatus().data;
  const valuationMutation = useMutation({
    mutationFn: (payload: { enabled?: boolean; reportCurrency?: string }) => valuationService.settings(payload),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['analytics'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['transactions'] });
      message.success('Estadísticas actualizadas');
    },
    onError: (e: unknown) => {
      const m = (e as { response?: { data?: { message?: string } } }).response?.data?.message;
      message.error(m ?? t('common.error'));
    },
  });

  const approvalMutation = useMutation({
    mutationFn: ({ memberId, autoApprove, autoApproveLimits }: { memberId: string; autoApprove: boolean; autoApproveLimits: Record<string, number> | null }) =>
      organizationsService.updateMemberApproval(orgId, memberId, { autoApprove, autoApproveLimits }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['members', orgId] });
      message.success('Autoconfirmar actualizado');
      setApprovalMember(null);
    },
    onError: () => {
      message.error(t('common.error'));
    },
  });

  const openApproval = (m: Member) => {
    setApprovalMember(m);
    setApprovalOn(!!m.autoApprove);
    setApprovalLimits(Object.fromEntries(Object.entries(m.autoApproveLimits ?? {}).map(([k, v]) => [k, formatScaled(v, 2, false)])));
  };

  const saveApproval = () => {
    if (!approvalMember || (approvalOn && !caps)) return;
    const limits = caps ?? approvalMember.autoApproveLimits ?? {};
    approvalMutation.mutate({
      memberId: approvalMember.id,
      autoApprove: approvalOn,
      autoApproveLimits: Object.keys(limits).length ? limits : null,
    });
  };

  const removeMemberMutation = useMutation({
    mutationFn: (memberId: string) => organizationsService.removeMember(orgId, memberId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['members', orgId] });
      message.success(t('organization.removeMemberSuccess'));
    },
    onError: () => {
      message.error(t('common.error'));
    },
  });

  const updateOrgMutation = useMutation({
    mutationFn: (payload: Partial<CreateOrganizationDto>) =>
      organizationsService.update(orgId, payload),
    onSuccess: (data: { name?: string; baseCurrency?: string }) => {
      const current = useAuthStore.getState().currentOrg;
      if (current) {
        const updated = {
          ...current,
          ...(data.name !== undefined && { name: data.name }),
          ...(data.baseCurrency !== undefined && { baseCurrency: data.baseCurrency }),
        };
        useAuthStore.getState().setCurrentOrg(updated);
      }
      message.success(t('organization.updateSuccess'));
    },
    onError: () => {
      message.error(t('common.error'));
    },
  });

  const regenerateTokenMutation = useMutation({
    mutationFn: (expelMemberIds?: string[]) =>
      organizationsService.regenerateToken(orgId, expelMemberIds),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['org-details', orgId] });
      queryClient.invalidateQueries({ queryKey: ['members', orgId] });
      message.success('Token regenerado');
      setRegenerateModalOpen(false);
      setSelectedExpelIds([]);
    },
    onError: () => {
      message.error(t('common.error'));
    },
  });

  const pairing = useMutation({
    mutationFn: () => organizationsService.generateTelegramPairing(orgId),
    onError: (error) => {
      if (isCancel(error)) return;
      message.error(isAxiosError(error) && error.response?.status === 403
        ? 'No se pudo autorizar el comando. Revisa tus permisos y el estado de Telegram en Ajustes.'
        : 'No se pudo generar el comando de conexión. Vuelve a intentarlo.');
    },
  });
  const pairingCode = pairing.data?.orgId === orgId ? pairing.data.code : undefined;
  const pairingCommand = pairingCode ? '/conectar ' + pairingCode : '';

  const disconnectTelegramMutation = useMutation({
    mutationFn: () => organizationsService.disconnectTelegram(orgId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['org-details', orgId] });
      pairing.reset();
      message.success('Telegram desconectado');
    },
    onError: () => {
      message.error(t('common.error'));
    },
  });

  // ---------- Handlers ----------

  const handleRoleChange = useCallback(
    (memberId: string, role: string) => {
      updateRoleMutation.mutate({ memberId, role });
    },
    [updateRoleMutation],
  );

  const handleRemoveMember = useCallback(
    (memberId: string) => {
      removeMemberMutation.mutate(memberId);
    },
    [removeMemberMutation],
  );

  const handleSaveSettings = useCallback(async () => {
    try {
      const values = await settingsForm.validateFields();
      updateOrgMutation.mutate(values);
    } catch {
      // Validation failed
    }
  }, [settingsForm, updateOrgMutation]);

  const handleCopyToken = useCallback(() => {
    if (orgDetails?.inviteToken) {
      navigator.clipboard.writeText(orgDetails.inviteToken);
      message.success('Token copiado al portapapeles');
    }
  }, [orgDetails, message]);

  const handleRegenerateToken = useCallback(() => {
    regenerateTokenMutation.mutate(
      selectedExpelIds.length > 0 ? selectedExpelIds : undefined,
    );
  }, [regenerateTokenMutation, selectedExpelIds]);

  // Non-owner members for the regenerate modal checklist
  const nonOwnerMembers = members.filter((m) => m.role !== Role.OWNER);

  // ---------- Loading ----------

  if (!orgId) {
    return (
      <div className={css.loading}>
        <Spin size="large" />
      </div>
    );
  }

  // ---------- Tab content: Members ----------

  const membersContent = (
    <div className={css.section}>
      <div className={css.sectionHead}>
        <h3 className={css.sectionTitle}>{t('organization.membersTab')}</h3>
        <span className={css.sectionCount}>{members.length}</span>
      </div>

      {membersLoading ? (
        <div className={css.emptyState}>
          <Spin />
        </div>
      ) : members.length === 0 ? (
        <div className={css.emptyState}>Sin miembros</div>
      ) : (
        members.map((member) => (
          <div key={member.id} className={css.memberRow}>
            <div className={css.memberAvatar}>
              {member.user.avatarUrl ? (
                <img src={member.user.avatarUrl} alt={member.user.name} />
              ) : (
                getInitials(member.user.name)
              )}
            </div>

            <div className={css.memberInfo}>
              <div className={css.memberName}>{member.user.name}</div>
              <div className={css.memberEmail}>{member.user.email}</div>
              {member.role === Role.ACCOUNTANT && (
                canManageMembers ? (
                  <Button type="link" size="small" style={{ padding: 0, height: 'auto' }} onClick={() => openApproval(member)}>
                    {approvalSummary(member)}
                  </Button>
                ) : (
                  <div className={css.memberEmail}>{approvalSummary(member)}</div>
                )
              )}
            </div>

            <div className={css.memberMeta}>
              <span className={css.memberJoined}>{formatDate(member.createdAt)}</span>
              {canManageMembers && member.role !== Role.OWNER ? (
                <Select
                  value={member.role}
                  size="small"
                  style={{ width: 140 }}
                  onChange={(value) => handleRoleChange(member.id, value)}
                  options={ROLE_OPTIONS.map((opt) => ({
                    label: t(opt.translationKey),
                    value: opt.value,
                  }))}
                />
              ) : (
                <span className={ROLE_CLASS[member.role]}>
                  {getRoleLabel(member.role, t)}
                </span>
              )}
            </div>

            <div className={css.memberActions}>
              {canManageMembers && member.role !== Role.OWNER && (
                <Popconfirm
                  title={t('organization.removeMember')}
                  description={t('organization.removeMemberConfirm')}
                  onConfirm={() => handleRemoveMember(member.id)}
                  okText={t('common.confirm')}
                  cancelText={t('common.cancel')}
                >
                  <Button type="text" size="small" danger icon={<DeleteOutlined />} />
                </Popconfirm>
              )}
            </div>
          </div>
        ))
      )}
    </div>
  );

  // ---------- Tab content: Settings ----------

  const settingsContent = canManageOrg ? (
    <>
      {/* General settings */}
      <div className={css.section}>
        <div className={css.sectionHead}>
          <h3 className={css.sectionTitle}>General</h3>
        </div>
        <div className={css.sectionBody}>
          <div className={css.settingsForm}>
            <Form
              form={settingsForm}
              layout="vertical"
              initialValues={{
                name: currentOrg?.name ?? '',
                baseCurrency: currentOrg?.baseCurrency ?? 'USD',
              }}
            >
              <Form.Item
                name="name"
                label={t('organization.orgName')}
                rules={[{ required: true, message: t('organization.orgName') }]}
              >
                <Input />
              </Form.Item>

              <Form.Item
                name="baseCurrency"
                label={t('organization.baseCurrency')}
                rules={[{ required: true, message: t('organization.baseCurrency') }]}
              >
                <Select
                  options={CURRENCIES.map((c) => ({
                    label: `${c.symbol} ${c.name} (${c.code})`,
                    value: c.code,
                  }))}
                />
              </Form.Item>

              <Form.Item>
                <Button
                  type="primary"
                  onClick={handleSaveSettings}
                  loading={updateOrgMutation.isPending}
                >
                  {t('common.save')}
                </Button>
              </Form.Item>
            </Form>
          </div>
        </div>
      </div>

      {/* Estadisticas en USD (valoracion FIFO) */}
      <div className={css.section}>
        <div className={css.sectionHead}>
          <h3 className={css.sectionTitle}>Estadísticas en una sola moneda</h3>
        </div>
        <div className={css.sectionBody}>
          <div className={css.settingsForm}>
            <p style={{ color: 'var(--eco-fg3)', marginTop: 0 }}>
              Valora todo en una moneda. Los gastos en MN (u otra moneda) se valoran a la tasa real de tus
              cambios, el más viejo primero. Lo que no viene de un cambio, a la tasa de elTOQUE de ese día.
            </p>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <Switch
                checked={!!valuation?.enabled}
                loading={valuationMutation.isPending}
                onChange={(enabled) => valuationMutation.mutate({ enabled })}
              />
              <span>Activar</span>
              <Select
                style={{ width: 160 }}
                value={valuation?.reportCurrency ?? 'USD'}
                disabled={!valuation?.enabled || !!valuation?.closedThrough}
                onChange={(reportCurrency) => valuationMutation.mutate({ reportCurrency })}
                options={CURRENCIES.filter((c) => c.code !== 'MN').map((c) => ({ label: `En ${c.code}`, value: c.code }))}
              />
            </div>
            {valuation?.closedThrough && (
              <p style={{ color: 'var(--eco-fg3)', fontSize: 12 }}>
                Hay meses cerrados (hasta {valuation.closedThrough}): para cambiar la moneda hay que reabrirlos.
              </p>
            )}
          </div>
        </div>
      </div>

      {/* Invite Token Section */}
      {orgDetails?.inviteToken && (
        <div className={css.section}>
          <div className={css.sectionHead}>
            <h3 className={css.sectionTitle}>Token de invitacion</h3>
          </div>
          <div className={css.sectionBody}>
            <div className={css.tokenRow}>
              <div className={css.tokenInput}>
                <Input value={orgDetails.inviteToken} readOnly />
              </div>
              <Button icon={<CopyOutlined />} onClick={handleCopyToken}>
                Copiar
              </Button>
            </div>

            <Button
              icon={<ReloadOutlined />}
              onClick={() => {
                setSelectedExpelIds([]);
                setRegenerateModalOpen(true);
              }}
              style={{ marginBottom: 12 }}
            >
              Regenerar token
            </Button>

            <div>
              <button
                className={css.helpToggle}
                onClick={() => setShowInviteHelp(!showInviteHelp)}
              >
                <InfoCircleOutlined />
                Como invitar miembros
              </button>
              {showInviteHelp && (
                <div className={css.helpContent}>
                  <div className={css.helpStep}>
                    <strong>1.</strong> Copia el token de invitacion usando el boton &quot;Copiar&quot;.
                  </div>
                  <div className={css.helpStep}>
                    <strong>2.</strong> Comparte el token con la persona que deseas invitar (por WhatsApp, correo, en persona, etc.).
                  </div>
                  <div className={css.helpStep}>
                    <strong>3.</strong> La persona pega el token en su panel usando &quot;Unirse a organizacion&quot; en el menu de organizaciones del header.
                  </div>
                  <div className={css.helpNote}>
                    Los nuevos miembros ingresan como Viewer. Puedes cambiar su rol desde la tabla de miembros.
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Telegram Section */}
      {orgDetails?.inviteToken && (
        <div className={css.section}>
          <div className={css.sectionHead}>
            <h3 className={css.sectionTitle}>Telegram</h3>
          </div>
          <div className={css.sectionBody}>
            {orgDetails.telegramConnected && (
              <div>
                <div className={css.telegramStatus}>
                  <span className={css.statusConnected}>Conectado</span>
                  <span className={css.statusText}>
                    Las notificaciones se envían al grupo principal de Telegram.
                  </span>
                </div>
                <Popconfirm
                  title="Desconectar Telegram"
                  styles={{ root: { maxWidth: 'min(360px, 92vw)' } }}
                  description="Se desactivarán las notificaciones y el acceso de todos los grupos y temas vinculados. Se borrarán las consultas guardadas en esos destinos."
                  onConfirm={() => disconnectTelegramMutation.mutate()}
                  okText="Desconectar"
                  cancelText="Cancelar"
                >
                  <Button
                    icon={<DisconnectOutlined />}
                    danger
                    loading={disconnectTelegramMutation.isPending}
                  >
                    Desconectar
                  </Button>
                </Popconfirm>
              </div>
            )}
            <div className={css.helpContent}>
              <p className={css.helpStep}>
                Añade el bot
                {import.meta.env.VITE_TELEGRAM_BOT_USERNAME ? ` @${import.meta.env.VITE_TELEGRAM_BOT_USERNAME}` : ' de Eco'}
                {' '}al grupo que administras. Envía el comando generado en el grupo o tema elegido.
              </p>
              <p className={css.helpStep}>
                Sus participantes podrán ver los mensajes financieros del bot.
                Se aplicarán los ajustes de IA de esta organización y se volverá a pedir consentimiento personal.
              </p>
              <Button
                type="primary"
                icon={<LinkOutlined />}
                loading={pairing.isPending}
                onClick={() => pairing.mutate()}
              >
                {pairingCode ? 'Renovar comando' : 'Generar comando de conexión'}
              </Button>
              {pairingCommand && (
                <div className={css.helpNote}>
                  <p>Un solo uso · Caduca en 10 minutos</p>
                  <code style={{ display: 'block', overflowWrap: 'anywhere' }}>{pairingCommand}</code>
                  <Button
                    icon={<CopyOutlined />}
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(pairingCommand);
                        message.success('Comando copiado');
                      } catch {
                        message.info('Selecciona el comando para copiarlo.');
                      }
                    }}
                  >
                    Copiar comando
                  </Button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  ) : null;

  // ---------- Tab definitions ----------

  const tabs = [
    { key: 'members' as const, label: t('organization.membersTab') },
    ...(canManageOrg
      ? [{ key: 'settings' as const, label: t('organization.settingsTab') }]
      : []),
  ];

  // ---------- Main render ----------

  return (
    <div className={css.page}>
      <div className={css.pageHead}>
        <div>
          <h1 className={css.pageTitle}>
            {currentOrg?.name ?? t('organization.title')}
          </h1>
          {orgDetails && (
            <div className={css.pageSub}>
              {orgDetails.slug} &middot; {orgDetails.plan}
            </div>
          )}
        </div>
      </div>

      {/* Segmented tab bar */}
      <div className={css.seg}>
        {tabs.map((tab) => (
          <button
            key={tab.key}
            className={activeTab === tab.key ? css.segBtnOn : css.segBtn}
            onClick={() => setActiveTab(tab.key)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Tab content */}
      {activeTab === 'members' && membersContent}
      {activeTab === 'settings' && settingsContent}

      {/* Autoconfirmar de un contador */}
      <Modal
        open={!!approvalMember}
        title={`Autoconfirmar · ${approvalMember?.user.name ?? ''}`}
        onCancel={() => setApprovalMember(null)}
        onOk={saveApproval}
        okButtonProps={{ disabled: approvalOn && !caps }}
        okText="Guardar"
        cancelText="Cancelar"
        confirmLoading={approvalMutation.isPending}
        destroyOnClose
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, margin: '8px 0 16px' }}>
          <Switch checked={approvalOn} onChange={setApprovalOn} />
          <span>Lo que anote entra aprobado sin pasar por un admin</span>
        </div>
        {approvalOn && (
          <>
            <p style={{ color: 'var(--eco-fg3)', fontSize: 13, marginTop: 0 }}>
              Sin ningún tope, todo entra solo. Si pones topes, entra solo lo que no los pase, y lo de una moneda sin tope espera aprobación.
            </p>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))', gap: 10 }}>
              {CURRENCIES.map((c) => (
                <div key={c.code} style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, color: 'var(--eco-fg2)' }}>
                  <label htmlFor={`limit-${c.code}`}>Hasta ({c.code})</label>
                  <CalculationInput
                    id={`limit-${c.code}`} label={`Hasta (${c.code})`}
                    optional limits={capLimits}
                    placeholder="—"
                    value={approvalLimits[c.code]}
                    onChange={(v) => setApprovalLimits((prev) => ({ ...prev, [c.code]: v }))}
                  />
                </div>
              ))}
            </div>
          </>
        )}
      </Modal>

      {/* Regenerate Token Modal */}
      <Modal
        open={regenerateModalOpen}
        title="Regenerar token de invitacion"
        onCancel={() => {
          setRegenerateModalOpen(false);
          setSelectedExpelIds([]);
        }}
        onOk={handleRegenerateToken}
        okText="Regenerar"
        cancelText="Cancelar"
        confirmLoading={regenerateTokenMutation.isPending}
        destroyOnClose
      >
        <p>Se generara un nuevo token. El token anterior dejara de funcionar.</p>

        {nonOwnerMembers.length > 0 && (
          <>
            <p style={{ color: 'var(--eco-fg3)' }}>
              Opcionalmente, selecciona miembros para expulsar:
            </p>
            <Checkbox.Group
              value={selectedExpelIds}
              onChange={(values) => setSelectedExpelIds(values as string[])}
              style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
            >
              {nonOwnerMembers.map((m) => (
                <Checkbox key={m.id} value={m.id}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                    <Avatar
                      size="small"
                      src={m.user.avatarUrl}
                      icon={!m.user.avatarUrl ? <UserOutlined /> : undefined}
                    />
                    <span>{m.user.name}</span>
                    <span style={{ color: 'var(--eco-fg3)' }}>({m.user.email})</span>
                  </span>
                </Checkbox>
              ))}
            </Checkbox.Group>
          </>
        )}
      </Modal>
    </div>
  );
}
