import unittest
from dataclasses import replace
from parity_gate import Capability, Sample, discrepancies

actions = {"schedule.read":"read","schedule.edit":"configure","schedule.run":"execute",
           "image.generate":"execute"}
family = Sample(True,"actor-a","household-a",True,{
    k:Capability(v,True,"none" if v=="read" else "same-approval",k,True)
    for k,v in actions.items()
})

class TestParity(unittest.TestCase):
    def test_same_for_two_independently_attested_people(self):
        for actor in ("actor-a","actor-b"):
            pair=replace(family,principal_ref=actor)
            self.assertEqual(discrepancies(pair,pair,actions),{})
    def test_missing_config_and_execution_not_covered_by_reads(self):
        im=replace(family,capabilities={"schedule.read":family.capabilities["schedule.read"]})
        self.assertEqual(set(discrepancies(family,im,actions)),set(actions)-{"schedule.read"})
    def test_images_cannot_be_accepted_without_delivery(self):
        im=replace(family,capabilities={**family.capabilities,
            "image.generate":replace(family.capabilities["image.generate"],delivery_ready=False)})
        self.assertEqual(discrepancies(family,im,actions),{"image.generate":"action_delivery_not_ready"})
    def test_stronger_or_weaker_confirmation_is_still_a_difference(self):
        for mode in ("none","additional"):
            im=replace(family,capabilities={**family.capabilities,
                "schedule.run":replace(family.capabilities["schedule.run"],confirmation=mode)})
            self.assertEqual(discrepancies(family,im,actions),{"schedule.run":"confirmation_differs"})
    def test_shared_bearer_or_stale_link_is_not_a_subject(self):
        for im in (replace(family,verified_individual=False),replace(family,proof_fresh=False),
                   replace(family,principal_ref="another-person"),replace(family,household_ref="other")):
            self.assertIn("identity",discrepancies(family,im,actions))
    def test_an_alternate_executor_cannot_count(self):
        im=replace(family,capabilities={**family.capabilities,
            "schedule.edit":replace(family.capabilities["schedule.edit"],handler="generic-shell")})
        self.assertEqual(discrepancies(family,im,actions),{"schedule.edit":"different_action_executor"})
    def test_deny_both_is_not_positive_acceptance(self):
        pair=replace(family,capabilities={**family.capabilities,
            "schedule.run":replace(family.capabilities["schedule.run"],allowed=False)})
        self.assertEqual(discrepancies(pair,pair,actions),{"schedule.run":"claimed_action_not_authorized_in_either_entry"})

if __name__=="__main__":
    unittest.main()
