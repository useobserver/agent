# Deploy the Observer Agent to Google Cloud

## Before you start

This puts the Observer Agent on a small Compute Engine VM (e2-micro) in your
project. It checks the services it can reach from the network you choose and
only dials out to Observer. Nothing connects in.

You need the agent's key: in Observer, open **Agents**, **Add agent**, and copy
the key. It starts with `obs_live_`.

<walkthrough-project-setup></walkthrough-project-setup>

## Choose the project

```sh
gcloud config set project <walkthrough-project-id/>
```

## Deploy

Run the script. It asks for the key (input hidden):

```sh
bash deploy/gcp/deploy.sh --zone us-central1-a
```

To check services in another network, add `--network <name>` and
`--subnet <name>`. In a subnet with Cloud NAT, add `--no-address`. Run
`bash deploy/gcp/deploy.sh --help` for every flag.

## Check it

In a minute or two the agent shows as online in Observer (**Agents**).

The script prints the command that shows the agent's logs, and the one that
removes everything it created.

<walkthrough-conclusion-trophy></walkthrough-conclusion-trophy>
