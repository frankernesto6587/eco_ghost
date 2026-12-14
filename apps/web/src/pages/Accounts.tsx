import { useState, useMemo } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Modal, Form, Input, Select, App, Dropdown, Spin } from 'antd';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { accountsService, type CreateAccountDto, type Account } from '@/services/accounts.service';
import { usePermissions } from '@/hooks/usePermissions';
import { formatAmount } from '@/lib/formatters';
import { invalidateMoneyQueries } from '@/lib/invalidateMoney';
import { CURRENCIES, AccountType } from '@ecoghost/shared';
import { useAuthStore } from '@/store/auth.store';
import { ArrowRight, Ellipsis, Plus } from 'lucide-react';
import { QueryError } from '@/components/feedback';
import { currencyOrder } from '@/lib/movements';
import w from '@/components/common/Workspace.module.css';
import css from './Accounts.module.css';

const ACCOUNT_TYPE_LABELS: Record<string, string> = {
  [AccountType.CASH]: 'Efectivo',
  [AccountType.BANK]: 'Banco',
  [AccountType.DIGITAL]: 'Digital',
  [AccountType.OTHER]: 'Otro',
};

function getInitials(name: string): string {
  return name
    .split(/[\s·\-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('');
}

export default function AccountsPage() {
  const { message, modal } = App.useApp();
  const { canManageMembers } = usePermissions();
  const queryClient = useQueryClient();

  const [params, setParams] = useSearchParams();
  const org = useAuthStore((state) => state.currentOrg);
  const [modalOpen, setModalOpen] = useState(false);
  const creatingFirst = canManageMembers && params.get('new') === '1';
  const [editingAccount, setEditingAccount] = useState<Account | null>(null);

  // --- Queries ---
  const { data: accounts = [], isLoading, isError, refetch } = useQuery<Account[]>({
    queryKey: ['accounts', org?.id],
    queryFn: () => accountsService.getAll(),
  });

  // --- Group by currency ---
  const grouped = useMemo(() => {
    const map = new Map<string, { accounts: Account[]; total: number }>();
    for (const acc of accounts) {
      const group = map.get(acc.currency) ?? { accounts: [], total: 0 };
      group.accounts.push(acc);
      group.total += acc.balance;
      map.set(acc.currency, group);
    }
    return currencyOrder([...map.keys()], org?.baseCurrency).map((currency) => ({ currency, ...map.get(currency)! }));
  }, [accounts, org?.baseCurrency]);

  // --- Mutations ---
  const createMutation = useMutation({
    mutationFn: (payload: CreateAccountDto) => accountsService.create(payload),
    onSuccess: () => {
      message.success('Cuenta creada correctamente');
      invalidateMoneyQueries(queryClient);
      closeModal();
    },
    onError: () => message.error('Error al crear la cuenta'),
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, payload }: { id: string; payload: Partial<CreateAccountDto> }) =>
      accountsService.update(id, payload),
    onSuccess: () => {
      message.success('Cuenta actualizada correctamente');
      invalidateMoneyQueries(queryClient);
      closeModal();
    },
    onError: () => message.error('Error al actualizar la cuenta'),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => accountsService.remove(id),
    onSuccess: () => {
      message.success('Cuenta desactivada');
      invalidateMoneyQueries(queryClient);
    },
    onError: () => message.error('No se pudo desactivar la cuenta'),
  });

  // --- Handlers ---
  function openCreateModal() {
    setEditingAccount(null);
    setModalOpen(true);
  }

  function openEditModal(account: Account) {
    setEditingAccount(account);
    setModalOpen(true);
  }

  function closeModal() {
    if (creatingFirst) setParams({}, { replace: true });
    setModalOpen(false);
    setEditingAccount(null);
  }

  function handleSubmit(values: { name: string; type: string; currency: string; icon?: string }) {
    const payload: CreateAccountDto = {
      name: values.name.trim(),
      type: values.type,
      currency: values.currency,
      icon: values.icon?.trim() || undefined,
    };

    if (editingAccount) {
      updateMutation.mutate({ id: editingAccount.id, payload });
    } else {
      createMutation.mutate(payload);
    }
  }

  function confirmDeactivate(account: Account) {
    modal.confirm({
      title: 'Desactivar cuenta',
      content: 'El saldo de ' + account.name + ' dejará de contar en el panel. Se conservarán sus movimientos.',
      okText: 'Desactivar',
      cancelText: 'Cancelar',
      okButtonProps: { danger: true },
      onOk: () => deleteMutation.mutate(account.id),
    });
  }

  const isSaving = createMutation.isPending || updateMutation.isPending;
  if (isLoading) return <div className={w.loading}><Spin size="large" /></div>;
  if (isError) return <QueryError message="No se pudieron cargar las cuentas." onRetry={() => refetch()} />;

  return (
    <div className={w.page}>
      <header className={w.head}>
        <div>
          <h1 className={w.title}>Cuentas</h1>
          <p className={w.subtitle}>{accounts.length === 1 ? '1 cuenta activa' : accounts.length + ' cuentas activas'}</p>
        </div>
        {canManageMembers && (
          <button className={w.primary} onClick={openCreateModal}><Plus size={17} />Nueva cuenta</button>
        )}
      </header>
      {grouped.length === 0 && <div className={w.card + ' ' + w.empty}>No hay cuentas registradas.</div>}
      {grouped.map(({ currency, total, accounts: group }) => (
        <section key={currency} className={css.group}>
          <header>
            <h2>{currency}</h2>
            <span>Total <strong>{formatAmount(total)} {currency}</strong></span>
          </header>
          <div className={css.cards}>
            {group.map((account) => (
              <article key={account.id} className={w.card + ' ' + css.account}>
                <div className={css.head}>
                  <span className={css.icon} aria-hidden="true">{account.icon || getInitials(account.name)}</span>
                  <div>
                    <h3>{canManageMembers
                      ? <button className={css.edit} onClick={() => openEditModal(account)}>{account.name}</button>
                      : account.name}</h3>
                    <span>{ACCOUNT_TYPE_LABELS[account.type] ?? account.type}</span>
                  </div>
                  {canManageMembers && (
                    <Dropdown trigger={['click']} placement="bottomRight" menu={{ items: [
                      { key: 'edit', label: 'Editar', onClick: () => openEditModal(account) },
                      { key: 'deactivate', label: 'Desactivar', danger: true, onClick: () => confirmDeactivate(account) },
                    ] }}>
                      <button aria-label={'Opciones de ' + account.name}><Ellipsis size={18} /></button>
                    </Dropdown>
                  )}
                </div>
                <div className={css.balance}>
                  <strong>{formatAmount(account.balance)}</strong> {account.currency}
                </div>
                {!!account.pendingCount && (
                  <p>{account.pendingCount} por aprobar · {formatAmount(account.pendingDelta ?? 0, true)} {account.currency}</p>
                )}
                <Link className={w.link} to={'/transactions?accountId=' + encodeURIComponent(account.id)}
                  aria-label={'Ver movimientos de ' + account.name}>
                  Ver movimientos <ArrowRight size={15} />
                </Link>
              </article>
            ))}
          </div>
        </section>
      ))}

      <Modal
        title={editingAccount ? 'Editar cuenta' : 'Nueva cuenta'}
        open={modalOpen || creatingFirst}
        onCancel={closeModal}
        okText={editingAccount ? 'Guardar cambios' : 'Crear cuenta'}
        okButtonProps={{ htmlType: 'submit', form: 'account-editor' }}
        confirmLoading={isSaving}
        cancelText="Cancelar"
        destroyOnHidden
      >
        <Form
          id="account-editor"
          layout="vertical"
          preserve={false}
          onFinish={handleSubmit}
          initialValues={{
            name: editingAccount?.name,
            icon: editingAccount?.icon || undefined,
            type: editingAccount?.type ?? AccountType.CASH,
            currency: editingAccount?.currency ?? org?.baseCurrency ?? 'USD',
          }}
        >
          <Form.Item
            name="name"
            label="Nombre"
            rules={[{ required: true, whitespace: true, message: 'El nombre es obligatorio' }]}
          >
            <Input placeholder="Efectivo en casa" maxLength={100} />
          </Form.Item>

          <Form.Item
            name="type"
            label="Tipo de cuenta"
            rules={[{ required: true, message: 'Seleccione un tipo' }]}
          >
            <Select>
              <Select.Option value={AccountType.CASH}>Efectivo</Select.Option>
              <Select.Option value={AccountType.BANK}>Banco</Select.Option>
              <Select.Option value={AccountType.DIGITAL}>Digital</Select.Option>
              <Select.Option value={AccountType.OTHER}>Otro</Select.Option>
            </Select>
          </Form.Item>

          <Form.Item
            name="currency"
            label="Moneda"
            rules={[{ required: true, message: 'Seleccione una moneda' }]}
          >
            <Select>
              {CURRENCIES.map((c) => (
                <Select.Option key={c.code} value={c.code}>
                  {c.symbol} {c.name} ({c.code})
                </Select.Option>
              ))}
            </Select>
          </Form.Item>

          <Form.Item name="icon" label="Icono (opcional)">
            <Input placeholder="Emoji o texto corto" maxLength={10} />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
