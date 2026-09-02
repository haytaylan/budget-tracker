import { TRANSACTION_TRANSFER_NATURE, TRANSACTION_TYPES } from '@bt/shared/types';
import { getCurrencyDecimals } from '@common/lib/currency-precision';
import type { Money } from '@common/types/money';
import { findOrThrowNotFound } from '@common/utils/find-or-throw-not-found';
import { t } from '@i18n/index';
import Accounts from '@models/accounts.model';
import type Properties from '@models/properties.model';
import { findTransactions } from '@models/transactions-query';
import { format, parseISO } from 'date-fns';
import { Op } from 'sequelize';

import { computePropertyValue } from './compute-property-value';

interface ReconstructAnchorParams {
  property: Properties;
  /** Optional cutoff — only include revaluation txs ≤ this date. Defaults to now. */
  asOf?: Date;
}

interface ReconstructedAnchor {
  /** Anchor value at `date`, expressed in the property's account currency. */
  value: Money;
  /** yyyy-MM-dd. Date the anchor was set (purchase or latest revaluation ≤ cutoff). */
  date: string;
  /** True if any revaluation was applied; false if anchor is the original purchase. */
  hasOverrides: boolean;
}

const getPropertyAccountDecimals = async ({ property }: { property: Properties }): Promise<number> => {
  const account = await findOrThrowNotFound({
    query: Accounts.findByPk(property.accountId, { attributes: ['currencyCode'] }),
    message: t({ key: 'accounts.accountNotFound' }),
  });
  return getCurrencyDecimals({ userId: property.userId, code: account.currencyCode });
};

/**
 * Walk the property's revaluation transactions forward from purchase, applying
 * each one's signed amount on top of the curve-projected value at that date.
 * Returns the final (anchor value, anchor date) — i.e. the post-tx value of the
 * latest revaluation, with all prior anchors collapsed into it.
 *
 * Used wherever the live `valueAnchor` field needs to be re-derived from tx
 * history rather than read directly: the AfterDestroy hook on Transactions
 * (when a revaluation is deleted) and the stats history calculator.
 */
export async function reconstructPropertyAnchor({
  property,
  asOf,
}: ReconstructAnchorParams): Promise<ReconstructedAnchor> {
  const cutoff = asOf ?? new Date();

  // Revaluations are written by the balance-adjustment flow, which stamps them as adjustments —
  // excluding those (the boundary's default) would erase every anchor after the purchase.
  const overrideTxs = await findTransactions({
    planned: 'exclude',
    access: 'unscoped-internal',
    balanceAdjustments: 'include',
    transfers: { natures: [TRANSACTION_TRANSFER_NATURE.transfer_out_wallet] },
    completeness: 'all',
    where: {
      accountId: property.accountId,
      time: { [Op.lte]: cutoff },
    },
    order: [
      ['time', 'ASC'],
      ['createdAt', 'ASC'],
    ],
  });

  if (!overrideTxs.length) {
    return { value: property.purchasePrice, date: property.purchaseDate, hasOverrides: false };
  }

  let anchorValue = property.purchasePrice;
  let anchorDateStr = property.purchaseDate;
  const annualRatePct = Number(property.annualAppreciationRatePct);
  // Each revaluation lands on a curve value held at the account currency's decimals.
  const decimals = await getPropertyAccountDecimals({ property });

  for (const tx of overrideTxs) {
    const txDateStr = format(tx.time, 'yyyy-MM-dd');

    const preTxValue = computePropertyValue({
      anchorValue,
      anchorDate: parseISO(anchorDateStr),
      asOf: parseISO(txDateStr),
      annualRatePct,
    });

    anchorValue = preTxValue
      .round(decimals)
      .add(tx.transactionType === TRANSACTION_TYPES.income ? tx.amount : tx.amount.negate());
    anchorDateStr = txDateStr;
  }

  return {
    value: anchorValue,
    date: anchorDateStr,
    hasOverrides: true,
  };
}
