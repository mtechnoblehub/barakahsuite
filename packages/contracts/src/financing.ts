import { z } from 'zod';
import type { ACCOUNT_TYPES } from './chart.js';
import type { AccountMappingKey, JournalType } from './ledger.js';

// Financiers and Islamic contracts (accounting framework, section 13; phase 6).

type AccountType = (typeof ACCOUNT_TYPES)[number];
/** 'received': others finance the business. 'provided': the business finances or invests in others. */
export const FINANCING_SIDES = ['received', 'provided'] as const;
export type FinancingSide = (typeof FINANCING_SIDES)[number];

/**
 * MONEY: cash or a bank. CHOSEN: an account the person picks. CARRY and ASSET: what the contract itself is held in.
 * CUSTOMER: lowers what a customer owes. SUPPLIER: lowers what a supplier is owed.
 */
export type PostTo =
  | 'MONEY'
  | 'CHOSEN'
  | 'CARRY'
  | 'ASSET'
  | 'CUSTOMER'
  | 'SUPPLIER'
  | AccountMappingKey;

export interface FinancingEventRule {
  label: string;
  /**
   * 'move': one debit, one credit. 'payment': shared between cost and agreed profit. 'accrue' and 'rebate': agreed
   * profit earned before it is paid, or given up. 'sell': something carried is sold for more or less than its value.
   * 'memo': goods are handed over as a pledge, which changes no account. 'pledge_sale': pledged goods are sold, and the
   * money is held for the person who pledged them until it settles their debt.
   */
  how: 'move' | 'payment' | 'accrue' | 'rebate' | 'sell' | 'memo' | 'pledge_sale';
  dr?: PostTo;
  cr?: PostTo;
  /** how the event changes what is outstanding, the asset held for the contract, and profit or rent due but not yet paid */
  carry?: 1 | -1;
  asset?: 1 | -1;
  profit?: 1 | -1;
  /** the account to pick, and the kinds it may be */
  choose?: { label: string; types: AccountType[] };
  /** what must be shown before this may be recorded */
  proof?: string;
  /** only the whole amount, never a part */
  whole?: boolean;
  /** cannot pass what was agreed */
  withinAgreed?: boolean;
  /** in total, never more than these other events of the contract */
  upTo?: { kinds: string[]; what: string };
  /** the customer or supplier is the other party to the contract, and is not picked */
  ofParty?: 'CUSTOMER' | 'SUPPLIER';
  journal?: JournalType;
}
export interface FinancingSideRule {
  /** who the business is in this contract */
  label: string;
  amountLabel: string;
  /** what is outstanding under the contract; a partnership may be equity or a liability */
  carry?: AccountMappingKey | { equity: AccountMappingKey; liability: AccountMappingKey };
  asset?: AccountMappingKey;
  /** a cost and an agreed profit, disclosed at the start and never increased for lateness */
  priced?: { profitTo: AccountMappingKey };
  /** profit and loss are shared from an approved basis */
  partnership?: boolean;
  events: Record<string, FinancingEventRule>;
}
export interface FinancingTypeRule {
  label: string;
  received?: FinancingSideRule;
  provided?: FinancingSideRule;
}

const move = (
  label: string,
  dr: PostTo,
  cr: PostTo,
  more: Omit<FinancingEventRule, 'label' | 'how' | 'dr' | 'cr'> = {},
): FinancingEventRule => ({ label, how: 'move', dr, cr, ...more });

const PAYMENT: FinancingEventRule = { label: 'Payment', how: 'payment' };
const ACCRUE: FinancingEventRule = { label: 'Profit due so far, not yet paid', how: 'accrue' };
const REBATE: FinancingEventRule = { label: 'Rebate on the profit', how: 'rebate' };
const LOSS = move('Loss or fall in value', 'INVESTMENT_LOSS', 'CARRY', {
  carry: -1,
  journal: 'J40',
});

const PARTNER_EVENTS: Record<string, FinancingEventRule> = {
  capital_in: move('Capital received', 'MONEY', 'CARRY', {
    carry: 1,
    withinAgreed: true,
    journal: 'J26',
  }),
  capital_out: move('Capital returned', 'CARRY', 'MONEY', { carry: -1, journal: 'J27' }),
  profit_paid: move('Profit paid', 'FINANCIER_PROFIT', 'MONEY', { profit: -1, journal: 'J29' }),
  profit_reinvested: move('Profit added to capital', 'FINANCIER_PROFIT', 'CARRY', {
    profit: -1,
    carry: 1,
    journal: 'J29',
  }),
  capital_waived: move('Capital the financier gave up', 'CARRY', 'OWNER_CAPITAL', {
    carry: -1,
    proof: 'How the financier agreed',
  }),
};

/** Rent or profit counted when it is due, then collected or given up. */
const due = (
  name: 'rent' | 'income',
  owed: AccountMappingKey,
  income: AccountMappingKey,
): Record<string, FinancingEventRule> => {
  const what = name === 'rent' ? 'Rent' : 'Profit';
  return {
    [`${name}_due`]: move(`${what} due to us, not yet received`, owed, income, {
      profit: 1,
      // profit is never counted because it is hoped for, only once it has been worked out from real results
      proof:
        name === 'rent'
          ? 'The period, and that the asset could be used in it'
          : 'The statement that declared this profit from actual results',
    }),
    [`${name}_collected`]: move(`${what} that was due, now received`, 'MONEY', owed, {
      profit: -1,
    }),
    [`${name}_written_off`]: move(
      `${what} that was due, and will not be paid`,
      'INVESTMENT_LOSS',
      owed,
      { profit: -1, proof: 'Why it will not be paid', journal: 'J40' },
    ),
  };
};

const invest = (income: AccountMappingKey): Record<string, FinancingEventRule> => ({
  invested: move('Money invested', 'CARRY', 'MONEY', { carry: 1, withinAgreed: true }),
  income: move('Profit received', 'MONEY', income),
  ...due('income', 'INVESTMENT_INCOME_DUE', income),
  returned: {
    label: 'Capital returned, or sold',
    how: 'sell',
    carry: -1,
  },
  loss: LOSS,
});

const ASSET_CHOICE = {
  label: 'Account for what you received',
  types: ['asset', 'expense'] as AccountType[],
};

/** Nothing may be charged for the guarantee itself, only for real work on it. */
const FEE_PROOF = 'The approval that this is for real work, not for the guarantee itself';
const HAWALA_PROOF = 'Agreement of everyone involved, in writing';

export const FINANCING_TYPES = {
  mudarabah: {
    label: 'Mudarabah',
    received: {
      label: 'We run the business with their capital',
      amountLabel: 'Capital agreed',
      carry: { equity: 'MUDARABAH_CAPITAL', liability: 'MUDARABAH_OBLIGATION' },
      partnership: true,
      events: PARTNER_EVENTS,
    },
    provided: {
      label: 'We provide the capital',
      amountLabel: 'Capital agreed',
      carry: 'MUDARABAH_INVESTMENT',
      events: invest('MUDARABAH_PROFIT'),
    },
  },
  musharakah: {
    label: 'Musharakah',
    received: {
      label: 'A partner puts capital into our business',
      amountLabel: 'Partner’s capital agreed',
      carry: { equity: 'MUSHARAKAH_CAPITAL', liability: 'MUSHARAKAH_OBLIGATION' },
      partnership: true,
      events: PARTNER_EVENTS,
    },
    provided: {
      label: 'We put capital into a partnership',
      amountLabel: 'Our capital agreed',
      carry: 'MUSHARAKAH_INVESTMENT',
      events: invest('MUSHARAKAH_PROFIT'),
    },
  },
  diminishing_musharakah: {
    label: 'Diminishing Musharakah',
    received: {
      label: 'We buy the partner’s share bit by bit',
      amountLabel: 'Partner’s share at the start',
      carry: { equity: 'MUSHARAKAH_CAPITAL', liability: 'MUSHARAKAH_OBLIGATION' },
      events: {
        share_funded: move('Partner paid for their share', 'MONEY', 'CARRY', {
          carry: 1,
          withinAgreed: true,
          journal: 'J26',
        }),
        share_funded_asset: move('Partner paid the seller directly', 'CHOSEN', 'CARRY', {
          carry: 1,
          withinAgreed: true,
          choose: { label: 'Account for the asset', types: ['asset'] },
          proof: 'Proof of joint ownership',
        }),
        share_bought: move('Bought part of their share', 'CARRY', 'MONEY', {
          carry: -1,
          journal: 'J27',
        }),
        rent_paid: move('Rent paid for using their share', 'FINANCING_COST', 'MONEY'),
        rent_due: move('Rent we owe, not yet paid', 'FINANCING_COST', 'FINANCIER_PROFIT', {
          profit: 1,
          proof: 'The period the rent is for',
        }),
        rent_due_paid: move('Rent that was owed, now paid', 'FINANCIER_PROFIT', 'MONEY', {
          profit: -1,
        }),
      },
    },
    provided: {
      label: 'The customer buys our share bit by bit',
      amountLabel: 'Our share at the start',
      carry: 'MUSHARAKAH_INVESTMENT',
      events: {
        share_funded: move('Paid for our share', 'CARRY', 'MONEY', {
          carry: 1,
          withinAgreed: true,
          proof: 'Proof of joint ownership',
        }),
        rent_received: move('Rent received for our share', 'MONEY', 'IJARAH_INCOME'),
        ...due('rent', 'RENT_RECEIVABLE', 'IJARAH_INCOME'),
        share_sold: { label: 'Sold part of our share', how: 'sell', carry: -1 },
        loss: LOSS,
      },
    },
  },
  murabaha: {
    label: 'Murabaha',
    received: {
      label: 'We buy goods from a financier and pay later',
      amountLabel: 'Cost of the goods',
      carry: 'MURABAHA_PAYABLE',
      priced: { profitTo: 'MURABAHA_EXPENSE' },
      events: {
        goods_received: move('Goods received', 'CHOSEN', 'CARRY', {
          carry: 1,
          withinAgreed: true,
          choose: ASSET_CHOICE,
          proof: 'Proof that the financier owned the goods first',
        }),
        payment: PAYMENT,
        profit_due: ACCRUE,
        rebate: REBATE,
      },
    },
    provided: {
      label: 'We buy goods and sell them on for payment later',
      amountLabel: 'Cost of the goods',
      carry: 'MURABAHA_RECEIVABLE',
      asset: 'MURABAHA_GOODS',
      priced: { profitTo: 'MURABAHA_PROFIT' },
      events: {
        goods_bought: move('Goods bought', 'ASSET', 'MONEY', {
          asset: 1,
          withinAgreed: true,
          proof: 'Proof that we own the goods',
        }),
        goods_sold: move('Goods sold to the customer', 'CARRY', 'ASSET', {
          carry: 1,
          asset: -1,
          whole: true,
          proof: 'Sale agreement showing the cost and the profit',
        }),
        payment: PAYMENT,
        profit_due: ACCRUE,
        rebate: REBATE,
        loss: LOSS,
      },
    },
  },
  ijarah: {
    label: 'Ijarah',
    received: {
      label: 'We rent the asset',
      amountLabel: 'Value of the right to use the asset',
      carry: 'IJARAH_LIABILITY',
      asset: 'RIGHT_OF_USE',
      priced: { profitTo: 'FINANCING_COST' },
      events: {
        lease_recognised: move('Long lease put in the books', 'ASSET', 'CARRY', {
          carry: 1,
          asset: 1,
          withinAgreed: true,
          proof: 'Why the lease is recognised',
        }),
        payment: { label: 'Payment on a long lease', how: 'payment' },
        profit_due: ACCRUE,
        rebate: REBATE,
        use_charge: move('Use of the asset for the period', 'AMORTIZATION_EXPENSE', 'ASSET', {
          asset: -1,
        }),
        rent_paid: move('Rent paid on a short lease', 'CHOSEN', 'MONEY', {
          choose: { label: 'Rent account', types: ['expense'] },
        }),
      },
    },
    provided: {
      label: 'We own the asset and rent it out',
      amountLabel: 'Cost of the asset',
      asset: 'IJARAH_ASSETS',
      events: {
        asset_bought: move('Asset bought', 'ASSET', 'MONEY', {
          asset: 1,
          withinAgreed: true,
          proof: 'Proof that we own the asset',
        }),
        rent_received: move('Rent received', 'MONEY', 'IJARAH_INCOME'),
        ...due('rent', 'RENT_RECEIVABLE', 'IJARAH_INCOME'),
        upkeep: move('Major repairs and Takaful we pay', 'IJARAH_COSTS', 'MONEY'),
        use_charge: move('Wear of the asset for the period', 'IJARAH_COSTS', 'ASSET', {
          asset: -1,
        }),
        asset_sold: { label: 'Asset sold or handed over', how: 'sell', asset: -1 },
      },
    },
  },
  salam: {
    label: 'Salam',
    received: {
      label: 'We are paid now and deliver goods later',
      amountLabel: 'Price paid in advance',
      carry: 'SALAM_OBLIGATION',
      events: {
        advance_in: move('Full price received', 'MONEY', 'CARRY', {
          carry: 1,
          withinAgreed: true,
        }),
        delivered: move('Goods delivered', 'CARRY', 'SALAM_SALES', { carry: -1 }),
        refunded: move('Advance returned', 'CARRY', 'MONEY', { carry: -1 }),
      },
    },
    provided: {
      label: 'We pay now and receive goods later',
      amountLabel: 'Price paid in advance',
      carry: 'SALAM_ASSETS',
      events: {
        advance_out: move('Full price paid', 'CARRY', 'MONEY', { carry: 1, withinAgreed: true }),
        goods_received: move('Goods received', 'CHOSEN', 'CARRY', {
          carry: -1,
          choose: ASSET_CHOICE,
        }),
        refund_in: move('Advance returned to us', 'MONEY', 'CARRY', { carry: -1 }),
        loss: LOSS,
      },
    },
  },
  istisna: {
    label: 'Istisna',
    received: {
      label: 'We make or build it for the customer',
      amountLabel: 'Contract price',
      carry: 'ISTISNA_OBLIGATION',
      events: {
        advance_in: move('Payment received', 'MONEY', 'CARRY', { carry: 1, withinAgreed: true }),
        milestone: move('Stage finished and accepted', 'CARRY', 'ISTISNA_REVENUE', {
          carry: -1,
          proof: 'Customer’s acceptance of the stage',
        }),
        refunded: move('Payment returned', 'CARRY', 'MONEY', { carry: -1 }),
      },
    },
    provided: {
      label: 'It is made or built for us',
      amountLabel: 'Contract price',
      carry: 'ISTISNA_ASSETS',
      events: {
        advance_out: move('Payment made', 'CARRY', 'MONEY', { carry: 1, withinAgreed: true }),
        goods_received: move('Finished work received', 'CHOSEN', 'CARRY', {
          carry: -1,
          choose: ASSET_CHOICE,
        }),
        refund_in: move('Payment returned to us', 'MONEY', 'CARRY', { carry: -1 }),
        loss: LOSS,
      },
    },
  },
  wakala: {
    label: 'Wakala',
    received: {
      label: 'We are the agent, holding their money',
      amountLabel: 'Money to be held',
      carry: 'CLIENT_FUNDS',
      events: {
        funds_in: move('Money received to hold', 'MONEY', 'CARRY', {
          carry: 1,
          withinAgreed: true,
        }),
        funds_used: move('Used as they instructed', 'CARRY', 'MONEY', { carry: -1 }),
        fee_kept: move('Our fee, taken from the money held', 'CARRY', 'WAKALA_FEES', { carry: -1 }),
        fee_in: move('Our fee, paid separately', 'MONEY', 'WAKALA_FEES'),
        funds_returned: move('Money returned', 'CARRY', 'MONEY', { carry: -1 }),
      },
    },
    provided: {
      label: 'An agent invests for us',
      amountLabel: 'Money to be invested',
      carry: 'FUND_INVESTMENT',
      events: {
        ...invest('INVESTMENT_INCOME'),
        fee_paid: move('Agent’s fee paid', 'FINANCING_COST', 'MONEY'),
      },
    },
  },
  sukuk: {
    label: 'Sukuk',
    received: {
      label: 'We issued the Sukuk',
      amountLabel: 'Amount issued',
      carry: 'SUKUK_OBLIGATION',
      events: {
        capital_in: PARTNER_EVENTS.capital_in!,
        distribution_due: move(
          'Distribution due to holders',
          'FINANCING_COST',
          'FINANCIER_PROFIT',
          {
            profit: 1,
            proof: 'Income of the Sukuk assets it is paid from',
          },
        ),
        profit_paid: move('Distribution paid', 'FINANCIER_PROFIT', 'MONEY', { profit: -1 }),
        capital_out: move('Redeemed', 'CARRY', 'MONEY', { carry: -1, journal: 'J27' }),
      },
    },
    provided: {
      label: 'We hold the Sukuk',
      amountLabel: 'Amount to invest',
      carry: 'SUKUK_INVESTMENT',
      events: {
        ...invest('SUKUK_INCOME'),
        gain: move('Rise in value', 'CARRY', 'INVESTMENT_INCOME', { carry: 1 }),
      },
    },
  },
  islamic_fund: {
    label: 'Islamic fund',
    provided: {
      label: 'We hold units in the fund',
      amountLabel: 'Amount to invest',
      carry: 'FUND_INVESTMENT',
      events: {
        ...invest('INVESTMENT_INCOME'),
        gain: move('Rise in value', 'CARRY', 'INVESTMENT_INCOME', { carry: 1 }),
      },
    },
  },
  non_interest_pension: {
    label: 'Non-interest pension',
    received: {
      label: 'Employer / employee pension obligations',
      amountLabel: 'Agreed contribution schedule',
      carry: 'PENSION_PAYABLE',
      events: {
        accrue: move('Accrue pension contribution', 'EMPLOYER_PENSION_EXPENSE', 'CARRY', {
          carry: 1,
        }),
        remit: move('Remit to PFA', 'CARRY', 'MONEY', { carry: -1 }),
      },
    },
    provided: {
      label: 'Pension fund investment / referral',
      amountLabel: 'Contribution amount',
      carry: 'FUND_INVESTMENT',
      events: {
        ...invest('INVESTMENT_INCOME'),
      },
    },
  },
  takaful: {
    label: 'Takaful cover',
    provided: {
      label: 'We are covered',
      amountLabel: 'Contribution agreed',
      carry: 'PREPAID_TAKAFUL',
      asset: 'TAKAFUL_CLAIMS',
      events: {
        contribution: move('Contribution paid', 'CARRY', 'MONEY', { carry: 1, withinAgreed: true }),
        cover_used: move('Cover used for the period', 'TAKAFUL_EXPENSE', 'CARRY', { carry: -1 }),
        claim_agreed: move('Claim accepted by the operator', 'ASSET', 'OTHER_INCOME', {
          asset: 1,
          proof: 'The operator’s decision',
        }),
        claim_paid: move('Claim paid to us', 'MONEY', 'ASSET', { asset: -1 }),
      },
    },
  },
  jualah: {
    label: 'Ju’alah',
    received: {
      label: 'We are paid for a result',
      amountLabel: 'Reward agreed',
      events: {
        reward_in: move('Reward received', 'MONEY', 'CHOSEN', {
          choose: { label: 'Income account', types: ['income'] },
          proof: 'The result that was reached',
        }),
      },
    },
    provided: {
      label: 'We pay for a result',
      amountLabel: 'Reward agreed',
      events: {
        reward_out: move('Reward paid', 'CHOSEN', 'MONEY', {
          choose: { label: 'Expense account', types: ['expense'] },
          proof: 'The result that was reached',
        }),
      },
    },
  },
  kafala: {
    label: 'Kafala (guarantee)',
    received: {
      label: 'Someone guarantees us',
      amountLabel: 'Amount guaranteed',
      carry: 'GUARANTOR_OWED',
      events: {
        fee_paid: move('Paid for their work on the guarantee', 'FINANCING_COST', 'MONEY', {
          proof: FEE_PROOF,
        }),
        paid_supplier: move('They paid a supplier for us', 'SUPPLIER', 'CARRY', {
          carry: 1,
          withinAgreed: true,
          proof: 'Proof that they paid',
          journal: 'J21',
        }),
        paid_other: move('They paid another debt for us', 'CHOSEN', 'CARRY', {
          carry: 1,
          withinAgreed: true,
          choose: { label: 'Account of the debt they paid', types: ['liability', 'expense'] },
          proof: 'Proof that they paid',
        }),
        repaid: move('We paid them back', 'CARRY', 'MONEY', { carry: -1 }),
        given_up: move('They gave up what we owe them', 'CARRY', 'OTHER_INCOME', {
          carry: -1,
          proof: 'How they agreed',
        }),
      },
    },
    provided: {
      label: 'We guarantee someone',
      amountLabel: 'Amount guaranteed',
      carry: 'GUARANTEE_OBLIGATION',
      asset: 'GUARANTEE_RECEIVABLE',
      events: {
        fee_in: move('Received for our work on the guarantee', 'MONEY', 'CHOSEN', {
          choose: { label: 'Income account', types: ['income'] },
          proof: FEE_PROOF,
        }),
        call_expected: move('We now expect to have to pay', 'GUARANTEE_COST', 'CARRY', {
          carry: 1,
          withinAgreed: true,
          proof: 'Why we expect to pay',
        }),
        not_needed: move('We no longer expect to pay', 'CARRY', 'GUARANTEE_COST', {
          carry: -1,
          proof: 'What changed',
        }),
        expected_paid: move('Paid what we expected to pay', 'CARRY', 'MONEY', { carry: -1 }),
        claim_back: move('They will pay back what we expected to lose', 'ASSET', 'GUARANTEE_COST', {
          asset: 1,
          upTo: { kinds: ['expected_paid'], what: 'was paid after we expected to' },
          proof: 'Their promise to pay it back',
        }),
        paid_for_them: move('Paid for them, to be paid back', 'ASSET', 'MONEY', {
          asset: 1,
          withinAgreed: true,
          proof: 'The demand, and our payment',
        }),
        paid_back: move('They paid us back', 'MONEY', 'ASSET', { asset: -1 }),
        loss: move('They will not pay us back', 'GUARANTEE_COST', 'ASSET', {
          asset: -1,
          proof: 'Why it will not be paid',
          journal: 'J40',
        }),
      },
    },
  },
  rahn: {
    label: 'Rahn (pledge)',
    received: {
      label: 'We hold their pledge',
      amountLabel: 'Value of the pledge',
      carry: 'PLEDGE_RECEIVED',
      events: {
        goods_in: {
          label: 'Pledged goods handed to us',
          how: 'memo',
          asset: 1,
          withinAgreed: true,
          proof: 'What was handed over, and where it is kept',
        },
        goods_back: { label: 'Pledged goods given back', how: 'memo', asset: -1 },
        goods_sold: {
          label: 'Pledged goods sold, because the debt was not paid',
          how: 'pledge_sale',
          carry: 1,
          asset: -1,
          proof: 'The unpaid debt, and the notice we gave',
        },
        cash_in: move('Pledged money received', 'MONEY', 'CARRY', {
          carry: 1,
          withinAgreed: true,
        }),
        cash_back: move('Money given back', 'CARRY', 'MONEY', { carry: -1 }),
        applied: move('Money kept to settle what a customer owes', 'CARRY', 'CUSTOMER', {
          carry: -1,
          proof: 'The debt that was due and not paid',
          journal: 'J21',
        }),
      },
    },
    provided: {
      label: 'They hold our pledge',
      amountLabel: 'Value of the pledge',
      carry: 'PLEDGE_PAID',
      events: {
        goods_out: {
          label: 'Our goods handed over as a pledge',
          how: 'memo',
          asset: 1,
          withinAgreed: true,
          proof: 'What was handed over, and who holds it',
        },
        goods_returned: {
          label: 'Our goods returned, or no longer pledged',
          how: 'memo',
          asset: -1,
        },
        cash_out: move('Our money handed over as a pledge', 'CARRY', 'MONEY', {
          carry: 1,
          withinAgreed: true,
        }),
        cash_returned: move('Our money given back', 'MONEY', 'CARRY', { carry: -1 }),
        taken: move('Our money kept to settle what we owe a supplier', 'SUPPLIER', 'CARRY', {
          carry: -1,
          proof: 'The debt it settled',
          journal: 'J21',
        }),
        lost: move('Our money kept, and not owed', 'INVESTMENT_LOSS', 'CARRY', {
          carry: -1,
          proof: 'Why it will not be given back',
          journal: 'J40',
        }),
      },
    },
  },
  hawala: {
    label: 'Hawala (transfer of debt)',
    received: {
      label: 'A debt was passed to us',
      amountLabel: 'Amount of the debt',
      carry: 'HAWALA_PAYABLE',
      asset: 'HAWALA_RECEIVABLE',
      events: {
        took_over_owed: move('We pay them instead of a supplier we owe', 'SUPPLIER', 'CARRY', {
          carry: 1,
          withinAgreed: true,
          proof: HAWALA_PROOF,
          journal: 'J21',
        }),
        took_over_claim: move('We pay them, and collect it from the debtor', 'ASSET', 'CARRY', {
          carry: 1,
          asset: 1,
          withinAgreed: true,
          proof: HAWALA_PROOF,
        }),
        payer_changed: move('They will pay us instead of a customer', 'ASSET', 'CUSTOMER', {
          asset: 1,
          withinAgreed: true,
          proof: HAWALA_PROOF,
          journal: 'J21',
        }),
        paid: move('We paid what we took over', 'CARRY', 'MONEY', { carry: -1 }),
        collected: move('We collected it', 'MONEY', 'ASSET', { asset: -1 }),
        loss: move('It will not be collected', 'INVESTMENT_LOSS', 'ASSET', {
          asset: -1,
          proof: 'Why it will not be paid',
          journal: 'J40',
        }),
      },
    },
    provided: {
      label: 'We passed on a debt',
      amountLabel: 'Amount of the debt',
      carry: 'HAWALA_PAYABLE',
      events: {
        passed_to_debtor: move(
          'They pay our supplier, from what they owe us',
          'SUPPLIER',
          'CUSTOMER',
          { withinAgreed: true, ofParty: 'CUSTOMER', proof: HAWALA_PROOF, journal: 'J21' },
        ),
        passed_on: move('They pay our supplier, and we owe them', 'SUPPLIER', 'CARRY', {
          carry: 1,
          withinAgreed: true,
          proof: HAWALA_PROOF,
          journal: 'J21',
        }),
        paid: move('We paid them', 'CARRY', 'MONEY', { carry: -1 }),
      },
    },
  },
} as const satisfies Record<string, FinancingTypeRule>;

export type FinancingType = keyof typeof FINANCING_TYPES;
export const FINANCING_TYPE_KEYS = Object.keys(FINANCING_TYPES) as [
  FinancingType,
  ...FinancingType[],
];
export const financingType = (type: string): FinancingTypeRule =>
  (FINANCING_TYPES as Record<string, FinancingTypeRule>)[type]!;
export const financingRule = (type: string, side: FinancingSide): FinancingSideRule | undefined =>
  financingType(type)?.[side];

/** Splits a payment between what is carried and the agreed profit not yet counted; the last payment clears both. */
export function splitPayment(paid: bigint, carried: bigint, profitLeft: bigint) {
  const left = carried + profitLeft;
  const profit = paid >= left ? profitLeft : (paid * profitLeft) / left;
  return { cost: paid - profit, profit };
}

/**
 * Shares a profit or loss. Profit follows the agreed ratios. An ordinary loss follows the capital each party put in,
 * whatever the profit ratio, and a financier cannot lose more than their capital.
 */
export function sharePartnership(
  result: bigint,
  partners: Array<{ id: string; shareBp: number; capital: bigint }>,
  ownCapital: bigint,
): Array<{ id: string; amount: bigint }> {
  if (result >= 0n)
    return partners.map((p) => ({ id: p.id, amount: (result * BigInt(p.shareBp)) / 10_000n }));
  const loss = -result;
  const total = partners.reduce((s, p) => s + p.capital, ownCapital);
  if (total <= 0n) return partners.map((p) => ({ id: p.id, amount: 0n }));
  return partners.map((p) => {
    const share = (loss * p.capital) / total;
    return { id: p.id, amount: -(share > p.capital ? p.capital : share) };
  });
}

// ---------------------------------------------------------------- requests

const kobo = z.string().regex(/^\d{1,15}$/, 'Amount in kobo, digits only');
const more0 = (message = 'Amount must be more than zero') =>
  kobo.refine((v) => BigInt(v) > 0n, message);
const signedKobo = z.string().regex(/^-?\d{1,15}$/, 'Amount in kobo, digits only');
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const text = (max: number) => z.string().trim().max(max).optional();
const reason = z.string().trim().min(3, 'Give a reason').max(500);

export const PARTY_KINDS = [
  'friend',
  'relative',
  'customer',
  'business',
  'bank',
  'organisation',
  'other',
] as const;
export const financingPartySchema = z
  .object({
    name: z.string().trim().min(2).max(200),
    kind: z.enum(PARTY_KINDS),
    /** a customer or supplier who is also a financier; the two balances are never joined */
    contactId: z.string().uuid().nullish(),
    phone: text(40),
    email: z.string().trim().email().max(200).optional(),
    notes: text(1000),
  })
  .strict();

export const AGREEMENT_STATUSES = ['none', 'to_sign', 'signed'] as const;
export const SIGNING_METHODS = ['electronic', 'physical', 'mixed'] as const;
const terms = {
  title: z.string().trim().min(2).max(200),
  projectId: z.string().uuid().nullish(),
  endDate: isoDate.nullish(),
  amountKobo: more0(),
  /** the agreed profit on a priced contract */
  profitKobo: kobo.default('0'),
  /** the other party's share of profit, in hundredths of a percent */
  shareBp: z.number().int().min(0).max(10_000).default(0),
  lossRule: text(1000),
  terms: text(4000),
  collateral: text(1000),
};
export const createFinancingContractSchema = z
  .object({
    ...terms,
    type: z.enum(FINANCING_TYPE_KEYS),
    side: z.enum(FINANCING_SIDES),
    partyId: z.string().uuid(),
    startDate: isoDate,
    /** a partnership only: whether the capital is equity of the business or owed back */
    capitalTreatment: z.enum(['equity', 'liability']).optional(),
    agreementStatus: z.enum(AGREEMENT_STATUSES).default('none'),
    signingMethod: z.enum(SIGNING_METHODS).optional(),
    agreementRef: text(200),
  })
  .strict()
  .superRefine((v, ctx) => {
    const bad = (path: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [path], message });
    const rule = financingRule(v.type, v.side);
    if (!rule) return bad('side', 'This contract has no such side');
    if (v.endDate && v.endDate < v.startDate) bad('endDate', 'It cannot end before it starts');
    if (rule.partnership && v.shareBp === 0) bad('shareBp', 'Give the financier’s share of profit');
    if (!rule.partnership && v.shareBp) bad('shareBp', 'Only a partnership shares profit');
    if (!rule.priced && v.profitKobo !== '0')
      bad('profitKobo', 'This contract has no fixed profit');
    if (typeof rule.carry === 'object' && !v.capitalTreatment)
      bad('capitalTreatment', 'Say whether the capital is equity or owed back');
  });

export const approveFinancingContractSchema = z
  .object({
    /** who approved the contract under Shariah, and where that is written */
    shariahApprovedBy: z.string().trim().min(2, 'Say who gave Shariah approval').max(200),
    shariahReference: z.string().trim().min(2, 'Give the approval reference').max(200),
  })
  .strict();

export const amendFinancingContractSchema = z
  .object({
    title: terms.title.optional(),
    endDate: isoDate.nullish(),
    amountKobo: more0().optional(),
    profitKobo: kobo.optional(),
    shareBp: z.number().int().min(1).max(10_000).optional(),
    lossRule: text(1000),
    terms: text(4000),
    collateral: text(1000),
    agreementStatus: z.enum(AGREEMENT_STATUSES).optional(),
    signingMethod: z.enum(SIGNING_METHODS).optional(),
    agreementRef: text(200),
    reason,
  })
  .strict();

export const recordFinancingEventSchema = z
  .object({
    kind: z.string().regex(/^[a-z_]{3,40}$/),
    amountKobo: kobo,
    date: isoDate,
    method: z.enum(['cash', 'bank_transfer']).default('bank_transfer'),
    bankAccountId: z.string().uuid().optional(),
    accountId: z.string().uuid().optional(),
    /** the customer or supplier whose balance this settles */
    contactId: z.string().uuid().optional(),
    /** a sale: how much of what is carried was given up */
    valueKobo: more0().optional(),
    reference: text(120),
    proof: text(500),
    note: text(500),
    /** the same receipt again is questioned; this says it is meant */
    confirmDuplicate: z.boolean().optional(),
  })
  .strict();

export const reverseFinancingEventSchema = z.object({ date: isoDate, reason }).strict();
export const closeFinancingContractSchema = z.object({ reason }).strict();

export const profitBasisSchema = z
  .object({
    /** left out, the whole business */
    projectId: z.string().uuid().nullish(),
    from: isoDate,
    to: isoDate,
    /** profit to share; below zero, a loss */
    resultKobo: signedKobo,
    /** what the business itself put in beside the partners, for sharing a loss */
    ownCapitalKobo: kobo.default('0'),
    /** a loss caused by the business's own fault is not shared */
    businessBearsLoss: z.boolean().default(false),
    note: text(1000),
  })
  .strict()
  .refine((v) => v.from <= v.to, { message: 'The dates are the wrong way round', path: ['to'] })
  .refine((v) => v.resultKobo !== '0' && v.resultKobo !== '-0', {
    message: 'There is nothing to share',
    path: ['resultKobo'],
  });
export const decideProfitBasisSchema = z
  .object({
    decision: z.enum(['approved', 'rejected']),
    note: text(500),
    /** when it is recorded, if the days it covers are already closed */
    date: isoDate.optional(),
  })
  .strict();

export const generateFinancingScheduleSchema = z
  .object({
    instalmentsCount: z.coerce.number().int().min(1).max(240),
    firstDueDate: isoDate,
    frequency: z.enum(['monthly', 'quarterly', 'semi_annual', 'annual']).default('monthly'),
  })
  .strict();

export const payFinancingInstalmentSchema = z
  .object({
    amountKobo: kobo.refine((v) => BigInt(v) > 0n, 'Amount must be greater than zero'),
    paidDate: isoDate,
    notes: text(300),
  })
  .strict();

export const restructureFinancingSchema = z
  .object({
    action: z.enum(['hardship_deferral', 'restructure']),
    reason: z.string().trim().min(3, 'Explain the hardship or restructuring terms').max(500),
    deferMonths: z.coerce.number().int().min(1).max(36).optional(),
    newInstalmentsCount: z.coerce.number().int().min(1).max(240).optional(),
    newFirstDueDate: isoDate.optional(),
  })
  .strict();
