#include "daemon/wheel.h"

#include <chrono>
#include <stdexcept>

#include "common/command_line.h"
#include "cryptonote_basic/cryptonote_basic_impl.h"
#include "cryptonote_core/cryptonote_core.h"
#include "cryptonote_core/wheel_reward.h"
#include "crypto/crypto.h"
#include "misc_log_ex.h"
#include "net/http_client.h"
#include "net/net_parse_helpers.h"
#include "storages/portable_storage_template_helper.h"
#include "string_tools.h"

#undef MONERO_DEFAULT_LOG_CATEGORY
#define MONERO_DEFAULT_LOG_CATEGORY "daemon.wheel"

namespace daemonize
{
  namespace
  {
    const command_line::arg_descriptor<std::string> arg_wheel_address{
      "wheel-address", "Join Wheel with a standard public Bicycle wallet address", ""
    };
    const command_line::arg_descriptor<std::string> arg_wheel_coordinator{
      "wheel-coordinator", "Wheel coordinator HTTPS origin. Local previews can use loopback HTTP", ""
    };

    struct wheel_request
    {
      std::string network;
      std::string token;
      std::string address;
      uint64_t height = 0;
      std::string tip;

      BEGIN_KV_SERIALIZE_MAP()
        KV_SERIALIZE(network)
        KV_SERIALIZE(token)
        KV_SERIALIZE(address)
        KV_SERIALIZE(height)
        KV_SERIALIZE(tip)
      END_KV_SERIALIZE_MAP()
    };

    struct wheel_response
    {
      std::string status;
      std::string error;
      std::string certificate;
      uint64_t position = 0;
      uint64_t estimatedHeight = 0;
      bool payoutEnabled = false;

      BEGIN_KV_SERIALIZE_MAP()
        KV_SERIALIZE_OPT(status, std::string{})
        KV_SERIALIZE_OPT(error, std::string{})
        KV_SERIALIZE_OPT(certificate, std::string{})
        KV_SERIALIZE_OPT(position, uint64_t{0})
        KV_SERIALIZE_OPT(estimatedHeight, uint64_t{0})
        KV_SERIALIZE_OPT(payoutEnabled, false)
      END_KV_SERIALIZE_MAP()
    };

    int request(epee::net_utils::http::http_simple_client& client, const char* path,
      wheel_request& payload, wheel_response& response)
    {
      using namespace std::chrono_literals;
      const epee::net_utils::http::fields_list headers{{"Content-Type", "application/json"}};
      const epee::net_utils::http::http_response_info* wire = nullptr;
      const auto data = epee::serialization::store_t_to_json(payload, 0, false);
      if (!client.invoke(path, "POST", data, 4s, &wire, headers) || !wire || wire->m_body.size() > 4096 ||
          !epee::serialization::load_t_from_json(response, wire->m_body))
        return 0;
      return wire->m_response_code;
    }
  }

  void wheel_client::init_options(boost::program_options::options_description& options)
  {
    command_line::add_arg(options, arg_wheel_address);
    command_line::add_arg(options, arg_wheel_coordinator);
  }

  wheel_client::wheel_client(const boost::program_options::variables_map& options, cryptonote::core& core)
    : m_core(core), m_address(command_line::get_arg(options, arg_wheel_address))
  {
    const auto origin = command_line::get_arg(options, arg_wheel_coordinator);
    if (m_address.empty() && origin.empty())
      return;
    const auto network = core.get_nettype();
    if (origin.empty() || (m_address.empty() && !cryptonote::wheel_rewards_active(network, 1)))
      throw std::runtime_error("Wheel needs a coordinator and a payout address. Mainnet and testnet miners can use a coordinator alone.");
    if (!m_address.empty())
    {
      cryptonote::address_parse_info address{};
      if (!cryptonote::get_account_address_from_str(address, network, m_address) || address.is_subaddress ||
          address.has_payment_id || cryptonote::get_account_address_as_str(network, false, address.address) != m_address)
        throw std::runtime_error("Wheel needs a standard public payout address for the selected Bicycle network");
    }

    epee::net_utils::http::url_content parsed{};
    if (origin.find_first_of("@?#\r\n") != std::string::npos || !epee::net_utils::parse_url(origin, parsed) ||
        parsed.host.empty() || (!parsed.uri.empty() && parsed.uri != "/"))
      throw std::runtime_error("Use the Wheel coordinator origin without a path or credentials");

    m_tls = parsed.schema == "https";
    const bool loopback = parsed.host == "127.0.0.1" || parsed.host == "::1";
    if (!m_tls && (parsed.schema != "http" || !loopback))
      throw std::runtime_error("Wheel requires HTTPS for remote coordinators");
    m_host = parsed.host;
    m_port = std::to_string(parsed.port ? parsed.port : m_tls ? 443 : 80);
  }

  wheel_client::~wheel_client()
  {
    stop();
  }

  void wheel_client::start()
  {
    if (m_host.empty() || m_thread.joinable())
      return;
    m_stop = false;
    m_thread = std::thread([this] {
      try { run(); }
      catch (const std::exception&) { MWARNING("Wheel: the local Wheel client stopped."); }
    });
  }

  void wheel_client::stop()
  {
    if (!m_thread.joinable())
      return;
    {
      const std::lock_guard<std::mutex> guard(m_mutex);
      m_stop = true;
    }
    m_wake.notify_one();
    m_thread.join();
  }

  void wheel_client::run()
  {
    using namespace std::chrono_literals;
    using epee::net_utils::ssl_support_t;
    epee::net_utils::http::http_simple_client client;
    client.set_server(m_host, m_port, boost::none, m_tls ? ssl_support_t::e_ssl_support_enabled : ssl_support_t::e_ssl_support_disabled);
    wheel_request payload;
    payload.address = m_address;
    payload.network = epee::string_tools::pod_to_hex(m_core.get_block_id_by_height(0));
    payload.token = epee::string_tools::pod_to_hex(crypto::rand<crypto::hash>());
    uint64_t position = 0, estimated = 0;
    int last_status = -1;
    bool attempted = false;
    const bool certificates = cryptonote::wheel_rewards_active(m_core.get_nettype(), 1);
    auto next_heartbeat = std::chrono::steady_clock::time_point{};

    std::unique_lock<std::mutex> lock(m_mutex);
    while (!m_stop)
    {
      lock.unlock();
      try
      {
        crypto::hash tip{};
        m_core.get_blockchain_top(payload.height, tip);
        payload.tip = epee::string_tools::pod_to_hex(tip);
        if (!m_address.empty() && std::chrono::steady_clock::now() >= next_heartbeat)
        {
          next_heartbeat = std::chrono::steady_clock::now() + 30s;
          wheel_response response;
          attempted = true;
          int code = request(client, "/api/wheel/heartbeat", payload, response);
          if (code == 200 && response.status == "queued" && response.position && response.estimatedHeight > payload.height)
          {
            if (last_status != code || position != response.position || estimated != response.estimatedHeight)
              MGINFO((response.payoutEnabled && certificates ? "Wheel" : "Wheel preview") << ": queued at position "
                  << response.position << ", estimated payout block " << response.estimatedHeight);
            position = response.position;
            estimated = response.estimatedHeight;
          }
          else
          {
            if (code == 200)
              code = 0;
            if (code != last_status)
            {
              if (code == 409 && response.error == "You are already running a Wheel from this IP.")
                MGINFO("Wheel: you are already running a Wheel from this IP. Retrying automatically.");
              else if (code == 425)
                MGINFO("Wheel: waiting for Bicycle to sync with the coordinator.");
              else
                MWARNING("Wheel: the coordinator did not accept the check. Retrying automatically.");
            }
          }
          last_status = code;
        }
        if (certificates)
        {
          wheel_response response;
          if (request(client, "/api/wheel/certificate", payload, response) == 200)
          {
            std::string decoded;
            if (response.status == "empty" || (response.status == "certified" && response.certificate.size() <= 510 &&
                epee::string_tools::parse_hexstr_to_binbuff(response.certificate, decoded)))
              m_core.get_blockchain_storage().set_wheel_certificate(std::move(decoded));
          }
        }
      }
      catch (const std::exception&)
      {
        if (last_status != 0)
          MWARNING("Wheel: the coordinator is temporarily unavailable. Retrying automatically.");
        last_status = 0;
      }
      lock.lock();
      m_wake.wait_for(lock, certificates ? 2s : 30s, [this] { return m_stop; });
    }
    lock.unlock();

    if (attempted)
    {
      try
      {
        wheel_response response;
        request(client, "/api/wheel/leave", payload, response);
      }
      catch (const std::exception&)
      {
        // The short lease expires even if a shutdown notification cannot be sent.
      }
    }
  }
}
