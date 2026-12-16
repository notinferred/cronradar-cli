class Cronradar < Formula
  desc "Monitor scheduled jobs and preview crontab changes from the terminal"
  homepage "https://cronradar.com/cli"
  license "MIT"

  base_url = "https://github.com/notinferred/cronradar-cli/releases/download/v0.2.3"

  on_macos do
    on_arm do
      url "#{base_url}/cronradar-darwin-arm64.tar.gz"
      sha256 "f09d5fab038fa41ded6bba776c085f4befffeba7ea1a15b2ce510ece85bd084c"
    end
    on_intel do
      url "#{base_url}/cronradar-darwin-x64.tar.gz"
      sha256 "08a22b5a5b471938e3f88962af52c583e406f4818f33763df437a61410a5fb9f"
    end
  end

  on_linux do
    on_arm do
      url "#{base_url}/cronradar-linux-arm64.tar.gz"
      sha256 "064bc8723e03a829e8662321d9790b16307bb69668dffdfa3e6178f2fdd549fd"
    end
    on_intel do
      url "#{base_url}/cronradar-linux-x64.tar.gz"
      sha256 "f7ae0f2d6a2b8acc5e4c53a6e8ec0df25c0b0eca20facfa9ea513bdfe601d9d5"
    end
  end

  def install
    bin.install "cronradar"
    prefix.install "LICENSE-node"
  end

  test do
    assert_equal version.to_s, shell_output("#{bin}/cronradar --version").strip
    (testpath/"sample.cron").write <<~CRON
      # cronradar: nightly-export
      0 2 * * * /usr/bin/true
    CRON
    preview = JSON.parse(shell_output("#{bin}/cronradar list --file sample.cron --json"))
    assert_equal ["nightly-export"], preview.fetch("items").map { |item| item.fetch("key") }
    refute preview.fetch("installed")

    system bin/"cronradar", "sync", "--file", "sample.cron", "--output", "preview.cron"
    assert_match "#{opt_bin}/cronradar", (testpath/"preview.cron").read
    system bin/"cronradar", "unsync", "--file", "preview.cron", "--output", "original.cron"
    assert_equal (testpath/"sample.cron").read, (testpath/"original.cron").read
  end
end
