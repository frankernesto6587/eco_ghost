import { api } from './api';

export interface CreateOrganizationDto {
  name: string;
  baseCurrency: string;
}

export const organizationsService = {
  async getAll() {
    const { data } = await api.get('/organizations');
    return data;
  },

  async create(payload: CreateOrganizationDto) {
    const { data } = await api.post('/organizations', payload);
    return data;
  },

  async update(id: string, payload: Partial<CreateOrganizationDto>) {
    const { data } = await api.patch(`/organizations/${id}`, payload);
    return data;
  },

  async getOne(id: string) {
    const { data } = await api.get(`/organizations/${id}`);
    return data;
  },

  async getMembers(id: string) {
    const { data } = await api.get(`/organizations/${id}/members`);
    return data;
  },

  async join(token: string) {
    const { data } = await api.post('/organizations/join', { token });
    return data;
  },

  async regenerateToken(orgId: string, expelMemberIds?: string[]) {
    const { data } = await api.post(`/organizations/${orgId}/regenerate-token`, { expelMemberIds });
    return data;
  },

  /** Autoconfirmar de un contador; topes en centavos por moneda (sin topes = todo entra solo). */
  async updateMemberApproval(
    orgId: string,
    memberId: string,
    payload: { autoApprove: boolean; autoApproveLimits?: Record<string, number> | null },
  ) {
    const { data } = await api.patch(`/organizations/${orgId}/members/${memberId}/approval`, payload);
    return data;
  },

  async updateMemberRole(orgId: string, memberId: string, payload: { role: string }) {
    const { data } = await api.patch(`/organizations/${orgId}/members/${memberId}`, payload);
    return data;
  },

  async removeMember(orgId: string, memberId: string) {
    await api.delete(`/organizations/${orgId}/members/${memberId}`);
  },

  async generateTelegramPairing(orgId: string) {
    const { data } = await api.post<{ code: string; expiresAt: string }>(`/organizations/${orgId}/telegram-pairing`);
    return { ...data, orgId };
  },

  async disconnectTelegram(orgId: string) {
    const { data } = await api.post(`/organizations/${orgId}/disconnect-telegram`);
    return data;
  },
};
