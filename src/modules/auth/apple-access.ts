import appleSignin from 'apple-signin-auth';
import { CONSTANTS } from '@/common/configuration/constants';
import logger from '@/common/lib/logger';

/** Whether the server has the key Apple needs before it will disconnect anyone. */
export const canDisconnectApple = (): boolean =>
  !!(CONSTANTS.APPLE_TEAM_ID && CONSTANTS.APPLE_KEY_ID && CONSTANTS.APPLE_PRIVATE_KEY);

/**
 * Takes All Even off the list of apps using someone's Apple account. Apple requires it when an
 * account is deleted. `code` comes from a fresh Apple sign-in on their phone, so no Apple token
 * is ever kept here. Never throws: trouble at Apple must not stop anyone deleting their account.
 */
export async function disconnectApple(appleId: string, code: string): Promise<void> {
  if (!canDisconnectApple()) return;
  try {
    const clientID = CONSTANTS.APPLE_BUNDLE_ID;
    const clientSecret = appleSignin.getClientSecret({
      clientID,
      teamID: CONSTANTS.APPLE_TEAM_ID,
      keyIdentifier: CONSTANTS.APPLE_KEY_ID,
      privateKey: Buffer.from(CONSTANTS.APPLE_PRIVATE_KEY, 'base64').toString('utf8'),
      expAfter: 300,
    });
    const tokens = await appleSignin.getAuthorizationToken(code, {
      clientID,
      clientSecret,
      redirectUri: '',
    });
    const { sub } = await appleSignin.verifyIdToken(tokens.id_token, { audience: clientID });
    if (sub !== appleId) {
      logger.warn('Not disconnecting Apple: they signed in with a different Apple account');
      return;
    }
    await appleSignin.revokeAuthorizationToken(tokens.refresh_token, {
      clientID,
      clientSecret,
      tokenTypeHint: 'refresh_token',
    });
    logger.info('Apple sign-in disconnected');
  } catch (error) {
    logger.error(`Could not disconnect Apple sign-in: ${error}`);
  }
}
