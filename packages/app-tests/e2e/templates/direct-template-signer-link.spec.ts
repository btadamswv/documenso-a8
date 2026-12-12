import { createDocumentFromDirectTemplate } from '@documenso/lib/server-only/template/create-document-from-direct-template';
import { signDirectLinkSigner } from '@documenso/lib/server-only/template/direct-link-signer';
import type { ApiRequestMetadata } from '@documenso/lib/universal/extract-request-metadata';
import { prisma } from '@documenso/prisma';
import { seedTeamMember } from '@documenso/prisma/seed/teams';
import { seedDirectTemplate } from '@documenso/prisma/seed/templates';
import { seedUser } from '@documenso/prisma/seed/users';
import { expect, test } from '@playwright/test';
import { DocumentSigningOrder, FieldType, RecipientRole } from '@prisma/client';

const requestMetadata: ApiRequestMetadata = {
  requestMetadata: {},
  source: 'app',
  auth: null,
};

const PLACEHOLDER_SIGNER_EMAIL = 'teammate-placeholder@documenso.com';

/**
 * A direct template where the visitor signs first and a placeholder signer signs second.
 * Visitor dictation is left off: the signed link alone must be enough to route the document.
 */
const seedSignerLinkTemplate = async () => {
  const { user, team } = await seedUser();

  const template = await seedDirectTemplate({
    title: '[TEST] Direct template signer link',
    userId: user.id,
    teamId: team.id,
  });

  await prisma.documentMeta.update({
    where: {
      id: template.documentMetaId,
    },
    data: {
      signingOrder: DocumentSigningOrder.SEQUENTIAL,
      allowDictateNextSigner: false,
    },
  });

  const envelopeItem = await prisma.envelopeItem.findFirstOrThrow({
    where: {
      envelopeId: template.id,
    },
  });

  const placeholderSigner = await prisma.recipient.create({
    data: {
      envelopeId: template.id,
      email: PLACEHOLDER_SIGNER_EMAIL,
      name: 'Teammate',
      token: Math.random().toString().slice(2, 12),
      role: RecipientRole.SIGNER,
      signingOrder: 2,
    },
  });

  await prisma.field.create({
    data: {
      envelopeId: template.id,
      envelopeItemId: envelopeItem.id,
      recipientId: placeholderSigner.id,
      type: FieldType.SIGNATURE,
      page: 1,
      positionX: 5,
      positionY: 40,
      width: 20,
      height: 5,
      customText: '',
      inserted: false,
    },
  });

  const directSignatureField = template.fields.find((field) => field.type === FieldType.SIGNATURE);

  if (!directSignatureField || !template.directLink) {
    throw new Error('Seeded direct template is missing its direct link or signature field');
  }

  // Read updatedAt last: the writes above bump it, and the flow rejects a stale value.
  const refreshed = await prisma.envelope.findFirstOrThrow({
    where: {
      id: template.id,
    },
  });

  return {
    team,
    directLinkToken: template.directLink.token,
    directSignatureFieldId: directSignatureField.id,
    templateUpdatedAt: refreshed.updatedAt,
  };
};

const signWithLink = async (seeded: Awaited<ReturnType<typeof seedSignerLinkTemplate>>, directLinkSigner: string) =>
  await createDocumentFromDirectTemplate({
    directRecipientName: 'Counterparty',
    directRecipientEmail: 'counterparty@documenso.com',
    directTemplateToken: seeded.directLinkToken,
    templateUpdatedAt: seeded.templateUpdatedAt,
    signedFieldValues: [
      {
        token: seeded.directLinkToken,
        fieldId: seeded.directSignatureFieldId,
        value: 'Counterparty',
        isBase64: false,
      },
    ],
    directLinkSigner,
    requestMetadata,
  });

test('[DIRECT_TEMPLATE_SIGNER_LINK]: routes the document to the team member named in a signed link', async () => {
  const seeded = await seedSignerLinkTemplate();
  const teammate = await seedTeamMember({ teamId: seeded.team.id, name: 'Jane Teammate' });

  const { envelopeId } = await signWithLink(
    seeded,
    signDirectLinkSigner({ directLinkToken: seeded.directLinkToken, email: teammate.email }),
  );

  const recipients = await prisma.recipient.findMany({
    where: {
      envelopeId,
    },
  });

  expect(recipients.find((recipient) => recipient.email === PLACEHOLDER_SIGNER_EMAIL)).toBeUndefined();
  expect(recipients.find((recipient) => recipient.email === teammate.email.toLowerCase())).toMatchObject({
    name: 'Jane Teammate',
    signingOrder: 2,
  });
});

test('[DIRECT_TEMPLATE_SIGNER_LINK]: rejects signer links that were tampered with or issued elsewhere', async () => {
  const seeded = await seedSignerLinkTemplate();
  const teammate = await seedTeamMember({ teamId: seeded.team.id });
  const { user: outsider } = await seedUser();
  const otherTemplate = await seedSignerLinkTemplate();

  const validSigner = signDirectLinkSigner({ directLinkToken: seeded.directLinkToken, email: teammate.email });
  const [, validSignature] = validSigner.split('.');

  // The teammate's signature with the outsider's email swapped in.
  const swappedEmail = `${Buffer.from(outsider.email.toLowerCase()).toString('base64url')}.${validSignature}`;

  // Correctly signed, but for someone outside the team.
  const signedOutsider = signDirectLinkSigner({ directLinkToken: seeded.directLinkToken, email: outsider.email });

  // Correctly signed for a teammate, but for another template's link.
  const otherLinkSigner = signDirectLinkSigner({
    directLinkToken: otherTemplate.directLinkToken,
    email: teammate.email,
  });

  await expect(signWithLink(seeded, swappedEmail)).rejects.toThrow('This signing link is invalid');
  await expect(signWithLink(seeded, otherLinkSigner)).rejects.toThrow('This signing link is invalid');
  await expect(signWithLink(seeded, signedOutsider)).rejects.toThrow('This signing link is no longer valid');

  const createdDocumentCount = await prisma.envelope.count({
    where: {
      templateId: {
        not: null,
      },
      recipients: {
        some: {
          email: 'counterparty@documenso.com',
        },
      },
      teamId: seeded.team.id,
    },
  });

  expect(createdDocumentCount).toBe(0);
});
