import { createHmac, timingSafeEqual } from 'node:crypto';

import { prisma } from '@documenso/prisma';

import { DOCUMENSO_ENCRYPTION_KEY } from '../../constants/crypto';

export { DIRECT_LINK_SIGNER_QUERY_PARAM } from '../../constants/direct-templates';

const computeSignature = (directLinkToken: string, email: string) => {
  if (!DOCUMENSO_ENCRYPTION_KEY) {
    throw new Error('Missing DOCUMENSO_ENCRYPTION_KEY');
  }

  // Bound to the direct link token so a signer value cannot be moved onto another template's link.
  return createHmac('sha256', DOCUMENSO_ENCRYPTION_KEY)
    .update(`direct-link-signer|v1|link:${directLinkToken}|email:${email}`)
    .digest();
};

/**
 * Build the `signer` query param value that routes a direct link document to `email` as the next signer.
 */
export const signDirectLinkSigner = ({ directLinkToken, email }: { directLinkToken: string; email: string }) => {
  const normalizedEmail = email.toLowerCase();

  const encodedEmail = Buffer.from(normalizedEmail, 'utf8').toString('base64url');
  const encodedSignature = computeSignature(directLinkToken, normalizedEmail).toString('base64url');

  return `${encodedEmail}.${encodedSignature}`;
};

/**
 * Returns the signer email when `signer` was issued for this direct link, otherwise null.
 */
export const verifyDirectLinkSigner = ({ directLinkToken, signer }: { directLinkToken: string; signer: string }) => {
  const [encodedEmail, encodedSignature, ...rest] = signer.split('.');

  if (!encodedEmail || !encodedSignature || rest.length > 0) {
    return null;
  }

  const email = Buffer.from(encodedEmail, 'base64url').toString('utf8');
  const providedSignature = Buffer.from(encodedSignature, 'base64url');
  const expectedSignature = computeSignature(directLinkToken, email);

  if (providedSignature.length !== expectedSignature.length) {
    return null;
  }

  if (!timingSafeEqual(providedSignature, expectedSignature)) {
    return null;
  }

  return email;
};

/**
 * A signed link only stays usable while its signer is still a member of the template's team,
 * so removing someone from the team revokes every link issued to them.
 */
export const findDirectLinkSignerTeamMember = async ({ teamId, email }: { teamId: number; email: string }) => {
  const member = await prisma.organisationMember.findFirst({
    where: {
      user: {
        email: {
          equals: email,
          mode: 'insensitive',
        },
      },
      organisationGroupMembers: {
        some: {
          group: {
            teamGroups: {
              some: {
                teamId,
              },
            },
          },
        },
      },
    },
    select: {
      user: {
        select: {
          email: true,
          name: true,
        },
      },
    },
  });

  if (!member) {
    return null;
  }

  return {
    email: member.user.email.toLowerCase(),
    name: member.user.name || member.user.email,
  };
};
