/**
 * Copyright 2025-present Coinbase Global, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *  http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { cdpClient } from '@/lib/cdp';
import { NextRequest, NextResponse } from 'next/server';
import { Address, formatUnits, parseUnits } from 'viem';
import { executeTransfers } from '@/lib/transfer';
import {
  erc20approveAbi,
  tokenDecimals,
  TokenKey,
  getTokenAddresses,
  isTokenKey,
} from '@/lib/constants';
import { TransferRequest } from '@/lib/types/transfer';
import { InsufficientBalanceError } from '@/lib/errors';
import { getUserByEmailHash, hashEmail, createUser } from '@/lib/db/user';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { encodeFunctionData } from 'viem';
import { randomUUID } from 'crypto';
import { publicClient } from '@/lib/viem';
import { getBalanceForAddress } from '@/lib/balance';
import { getNetworkConfig } from '@/lib/network';

const { network } = getNetworkConfig();

// Email validation regex
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    // Keep the API route independently protected even though middleware also
    // guards /api/account/*.
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }

    const { recipients, token } = body as Partial<TransferRequest>;

    if (!Array.isArray(recipients) || recipients.length === 0) {
      return NextResponse.json(
        { error: 'At least one recipient is required' },
        { status: 400 }
      );
    }

    if (typeof token !== 'string' || !isTokenKey(token.toLowerCase())) {
      return NextResponse.json(
        { error: 'Unsupported token. Choose ETH, USDC, EURC, or cbBTC.' },
        { status: 400 }
      );
    }

    const tokenKey = token.toLowerCase() as TokenKey;
    const decimalPrecision = tokenDecimals[tokenKey];

    const malformedRecipientIndex = recipients.findIndex(
      (recipient) =>
        !recipient ||
        typeof recipient !== 'object' ||
        typeof recipient.recipientId !== 'string' ||
        typeof recipient.amount !== 'string'
    );

    if (malformedRecipientIndex !== -1) {
      return NextResponse.json(
        { error: `Invalid recipient data in row ${malformedRecipientIndex + 1}` },
        { status: 400 }
      );
    }

    const normalizedRecipients = recipients.map((recipient) => ({
      recipientId: recipient.recipientId.trim(),
      amount: recipient.amount.trim(),
    }));

    const invalidEmails = normalizedRecipients
      .map((recipient, index) => ({ email: recipient.recipientId, index }))
      .filter(({ email }) => !EMAIL_REGEX.test(email));

    if (invalidEmails.length > 0) {
      return NextResponse.json(
        {
          error: `Invalid email format in row ${invalidEmails[0].index + 1}`,
        },
        { status: 400 }
      );
    }

    const invalidAmount = normalizedRecipients.findIndex(({ amount }) => {
      if (!/^\d+(?:\.\d+)?$/.test(amount)) {
        return true;
      }

      const fractionalDigits = amount.split('.')[1]?.length ?? 0;
      if (fractionalDigits > decimalPrecision) {
        return true;
      }

      return parseUnits(amount, decimalPrecision) <= BigInt(0);
    });

    if (invalidAmount !== -1) {
      return NextResponse.json(
        {
          error: `Invalid amount in row ${invalidAmount + 1}: enter a positive amount with no more than ${decimalPrecision} decimal places`,
        },
        { status: 400 }
      );
    }

    const account = await cdpClient.evm.getAccount({ name: session.user.id });
    const amounts = normalizedRecipients.map((recipient) =>
      parseUnits(recipient.amount, decimalPrecision)
    );
    const totalTransferAmount = amounts.reduce(
      (sum, amount) => sum + amount,
      BigInt(0)
    );

    const tokenBalance = await getBalanceForAddress(account.address, tokenKey);
    const rawTokenBalance = parseUnits(tokenBalance, decimalPrecision);
    if (rawTokenBalance < totalTransferAmount) {
      throw new InsufficientBalanceError(
        `Insufficient ${tokenKey} balance for transfer. Required: ${formatUnits(totalTransferAmount, decimalPrecision)} ${tokenKey}`
      );
    }

    const recipientAccounts = await Promise.all(
      normalizedRecipients.map(async ({ recipientId }) => {
        const sha256Email = hashEmail(recipientId);
        let user = await getUserByEmailHash(sha256Email);

        if (!user) {
          user = await createUser(sha256Email, '');
        }

        return await cdpClient.evm.getOrCreateAccount({ name: user.userId });
      })
    );
    const recipientAddresses = recipientAccounts.map(
      (recipientAccount) => recipientAccount.address as Address
    );

    if (tokenKey !== 'eth') {
      const tokenAddress = getTokenAddresses(network === 'base')[tokenKey];
      const approval = await cdpClient.evm.sendTransaction({
        address: account.address as `0x${string}`,
        transaction: {
          to: tokenAddress,
          data: encodeFunctionData({
            abi: erc20approveAbi,
            functionName: 'approve',
            args: [
              process.env.GASLITE_DROP_ADDRESS as Address,
              totalTransferAmount,
            ],
          }),
          value: BigInt(0),
          type: 'eip1559',
        },
        network,
        idempotencyKey: randomUUID(),
      });

      await publicClient.waitForTransactionReceipt({
        hash: approval.transactionHash as `0x${string}`,
      });
    }

    const result = await executeTransfers({
      senderAccount: account,
      token: tokenKey,
      addresses: recipientAddresses,
      amounts,
      totalAmount: totalTransferAmount,
    });

    if (!result.success) {
      return NextResponse.json(
        {
          recipients: normalizedRecipients,
          result,
          error: result.error ?? 'Transfer failed',
        },
        { status: 502 }
      );
    }

    return NextResponse.json({ recipients: normalizedRecipients, result });
  } catch (error) {
    console.error('Transfer error:', error);
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : 'Failed to process transfer',
      },
      { status: error instanceof InsufficientBalanceError ? 422 : 500 }
    );
  }
}
