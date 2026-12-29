#pragma once

#include <condition_variable>
#include <cstdint>
#include <mutex>
#include <string>
#include <thread>

#include <boost/program_options/options_description.hpp>
#include <boost/program_options/variables_map.hpp>

namespace cryptonote { class core; }

namespace daemonize
{
  class wheel_client
  {
  public:
    static void init_options(boost::program_options::options_description& options);
    wheel_client(const boost::program_options::variables_map& options, cryptonote::core& core);
    ~wheel_client();

    void start();
    void stop();

  private:
    void run();

    cryptonote::core& m_core;
    std::string m_address;
    std::string m_host;
    std::string m_port;
    bool m_tls = false;
    std::mutex m_mutex;
    std::condition_variable m_wake;
    bool m_stop = false;
    std::thread m_thread;
  };
}
