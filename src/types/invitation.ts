import type { ComponentType, LazyExoticComponent } from 'react';
import type { Invitation, InvitationCategory, InvitationImage, InvitationTemplateId } from '../../api/src/invitations/content';
export type * from '../../api/src/invitations/content';

export type InvitationTemplateMetadata = {
  id: InvitationTemplateId;
  name: string;
  description: string;
  category: InvitationCategory;
  categoryLabel: string;
  previewImage: InvitationImage;
  recommendedFor: string;
};

export type InvitationTemplate = InvitationTemplateMetadata & {
  component: LazyExoticComponent<ComponentType<InvitationTemplateProps>>;
};

export type InvitationTemplateProps = {
  invitation: Invitation;
  isDemo?: boolean;
};

export type LoadedInvitation = {
  invitation: Invitation;
  fileName: string;
};

export type InvalidInvitation = {
  fileName: string;
  errors: readonly string[];
};
