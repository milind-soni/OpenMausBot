cask "openmausbot" do
  arch arm: "arm64", intel: "x64"

  version "0.1.221"
  sha256 arm:   "099800864ef1abcdd8e5004374bd0919cdd8bc1efe5ab7aa2aeffb78fded8e31",
         intel: "8080915b2d67f146b225743f473c923777ef5328e2bb3a56704024ef908894a8"

  url "https://github.com/milind-soni/OpenMausBot/releases/download/v#{version}/OpenMausBot-#{version}-#{arch}.dmg"
  name "OpenMausBot"
  desc "Desktop workspace for AI assistants"
  homepage "https://github.com/milind-soni/OpenMausBot"

  auto_updates true
  depends_on macos: :monterey

  app "OpenMausBot.app"
end
