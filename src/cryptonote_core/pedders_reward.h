#pragma once

#include "cryptonote_basic/cryptonote_basic.h"

namespace cryptonote
{
  struct pedders_reward_config
  {
    uint64_t activation_height = 0;
    account_public_address recipient{};

    const account_public_address* recipient_at(uint64_t height) const
    {
      return activation_height != 0 && height >= activation_height ? &recipient : nullptr;
    }
  };

  struct pedders_payout
  {
    const account_public_address& recipient;
    const crypto::hash& previous_block;
  };

  enum class coinbase_payout_type { pedders, wheel };

  struct coinbase_payout
  {
    account_public_address recipient;
    uint64_t amount;
    coinbase_payout_type type;
  };

  bool load_pedders_reward(network_type network, pedders_reward_config& config);
  bool check_mainnet_pedders_genesis(const transaction& genesis_coinbase, const account_public_address& recipient);
  uint64_t pedders_reward_amount(uint64_t subsidy);
  bool add_coinbase_payouts(transaction& tx, const std::vector<coinbase_payout>& payouts,
    uint64_t height, const crypto::hash& parent, const crypto::public_key& miner_tx_key);
  bool check_coinbase_payouts(const transaction& tx, const std::vector<coinbase_payout>& payouts,
    uint64_t height, const crypto::hash& parent);
  bool check_pedders_output(const transaction& tx, const pedders_payout& payout,
    uint64_t height, uint64_t amount);
}
